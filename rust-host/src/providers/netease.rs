//! NetEase Cloud Music YRC provider matching `core/providers/yrc.py`.

use std::time::Duration;

use serde_json::{json, Value};

use crate::lyrics::parser::parse_yrc;
use crate::lyrics::count_syllables;
use crate::providers::{
    is_html_response, lines_look_corrupt, reqwest_to_http_resp, HttpResponse, LyricResult,
    ProviderCooldown, TrackQuery,
};

pub const NETEASE_SOURCE_LABEL: &str = "NetEase (YRC)";
pub const NETEASE_SEARCH_URL: &str = "https://music.163.com/api/cloudsearch/pc";
pub const NETEASE_LYRIC_URL: &str = "https://music.163.com/api/song/lyric/v1";
const BROWSER_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const DURATION_TOLERANCE_MS: f64 = 7000.0;

fn norm_text(val: &str) -> String {
    val.to_lowercase()
        .chars()
        .map(|c| if c.is_alphanumeric() || c.is_whitespace() { c } else { ' ' })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn pick_song_id(songs: &[Value], query: &TrackQuery) -> Option<i64> {
    let t_title = norm_text(if query.clean_title.is_empty() {
        &query.title
    } else {
        &query.clean_title
    });
    let t_artist = norm_text(if query.primary_artist.is_empty() {
        &query.artist
    } else {
        &query.primary_artist
    });
    let t_dur = query.duration_ms.filter(|&d| d > 0.0);

    let mut best_id = None;
    let mut best_score = f64::INFINITY;
    for song in songs {
        let Some(id) = song.get("id").and_then(|v| v.as_i64()) else {
            continue;
        };
        let s_title = norm_text(song.get("name").and_then(|v| v.as_str()).unwrap_or(""));
        let artists = song
            .get("ar")
            .or_else(|| song.get("artists"))
            .and_then(|v| v.as_array());
        let artist_names: Vec<String> = artists
            .map(|arr| {
                arr.iter()
                    .filter_map(|a| a.get("name").and_then(|n| n.as_str()).map(norm_text))
                    .collect()
            })
            .unwrap_or_default();

        let title_ok = !t_title.is_empty()
            && (t_title == s_title || t_title.contains(&s_title) || s_title.contains(&t_title));
        let artist_ok = t_artist.is_empty()
            || artist_names
                .iter()
                .any(|a| !a.is_empty() && (a.contains(&t_artist) || t_artist.contains(a)));
        if !title_ok || !artist_ok {
            continue;
        }
        let dur_penalty = if let Some(td) = t_dur {
            let song_dt = song
                .get("dt")
                .or_else(|| song.get("duration"))
                .and_then(|v| v.as_f64())
                .unwrap_or(0.0);
            if song_dt > 0.0 {
                let diff = (song_dt - td).abs();
                if diff > DURATION_TOLERANCE_MS {
                    continue;
                }
                diff
            } else {
                DURATION_TOLERANCE_MS
            }
        } else {
            0.0
        };
        let exact_bonus = if s_title == t_title { 0.0 } else { 500.0 };
        let score = dur_penalty + exact_bonus;
        if score < best_score {
            best_score = score;
            best_id = Some(id);
        }
    }
    best_id
}

pub fn parse_search_response(
    resp: &HttpResponse,
    query: &TrackQuery,
    cooldown: &mut ProviderCooldown,
) -> Option<i64> {
    if matches!(resp.status, 403 | 429 | 503) {
        cooldown.trip_from_response(resp);
        return None;
    }
    if resp.status != 200 || is_html_response(resp) {
        return None;
    }
    let payload = resp.json()?;
    let songs = payload
        .get("result")
        .and_then(|r| r.get("songs"))
        .and_then(|s| s.as_array())?;
    pick_song_id(songs, query)
}

pub fn parse_lyric_response(
    resp: &HttpResponse,
    query: &TrackQuery,
    cooldown: &mut ProviderCooldown,
) -> Option<LyricResult> {
    if matches!(resp.status, 403 | 429 | 503) {
        cooldown.trip_from_response(resp);
        return None;
    }
    if resp.status != 200 || is_html_response(resp) {
        return None;
    }
    let payload = resp.json()?;
    let yrc_text = payload
        .get("yrc")
        .and_then(|y| y.get("lyric"))
        .and_then(|v| v.as_str())?;
    if yrc_text.trim().is_empty() {
        return None;
    }
    let trans_text = payload
        .get("ytlrc")
        .and_then(|y| y.get("lyric"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let roma_text = payload
        .get("yromalrc")
        .and_then(|y| y.get("lyric"))
        .and_then(|v| v.as_str())
        .unwrap_or("");

    let lines = parse_yrc(yrc_text, trans_text, roma_text);
    if lines.is_empty() || lines_look_corrupt(&lines) {
        return None;
    }
    let syls = count_syllables(&lines);
    if syls == 0 {
        return None;
    }

    Some(LyricResult {
        lines,
        source: NETEASE_SOURCE_LABEL.to_string(),
        provider_id: "netease".to_string(),
        timing: "Syllable".to_string(),
        syllables: syls,
        attribution: json!({
            "provider": "netease",
            "provider_label": "NetEase Cloud Music",
            "raw_source": "netease_yrc",
            "songwriters": [],
            "maker": Value::Null,
            "uploader": Value::Null,
            "url": "https://music.163.com"
        }),
        track_id: query.spotify_track_id.clone(),
        extra_diag: json!({}),
    })
}

pub async fn fetch_http(
    client: &reqwest::Client,
    query: &TrackQuery,
    cooldown: &mut ProviderCooldown,
) -> Option<LyricResult> {
    let term = format!(
        "{} {}",
        if query.clean_title.is_empty() {
            &query.title
        } else {
            &query.clean_title
        },
        if query.primary_artist.is_empty() {
            &query.artist
        } else {
            &query.primary_artist
        }
    )
    .trim()
    .to_string();
    if term.is_empty() {
        return None;
    }

    let search_res = client
        .post(NETEASE_SEARCH_URL)
        .header("Referer", "https://music.163.com/")
        .header("Origin", "https://music.163.com")
        .header("User-Agent", BROWSER_UA)
        .timeout(Duration::from_millis(2500))
        .form(&[("s", term.as_str()), ("type", "1"), ("limit", "5"), ("offset", "0")])
        .send()
        .await
        .ok()?;
    let search_http = reqwest_to_http_resp(search_res).await?;
    let song_id = parse_search_response(&search_http, query, cooldown)?;

    let lyric_res = client
        .get(NETEASE_LYRIC_URL)
        .header("Referer", "https://music.163.com/")
        .header("Origin", "https://music.163.com")
        .header("User-Agent", BROWSER_UA)
        .timeout(Duration::from_millis(2500))
        .query(&[
            ("id", song_id.to_string()),
            ("lv", "-1".to_string()),
            ("tv", "-1".to_string()),
            ("rv", "-1".to_string()),
            ("kv", "-1".to_string()),
            ("yv", "-1".to_string()),
            ("ytv", "-1".to_string()),
            ("yrv", "-1".to_string()),
        ])
        .send()
        .await
        .ok()?;
    let lyric_http = reqwest_to_http_resp(lyric_res).await?;
    parse_lyric_response(&lyric_http, query, cooldown)
}
