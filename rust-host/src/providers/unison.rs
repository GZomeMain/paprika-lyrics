//! Unison (Better Lyrics) keyless community provider matching `core/providers/unison.py`.

use std::collections::HashSet;
use std::sync::OnceLock;
use std::time::Duration;

use regex::Regex;
use serde_json::{json, Value};

use crate::lyrics::parser::parse_lrc;
use crate::lyrics::ttml::parse_ttml;
use crate::lyrics::{count_syllables, percent_encode, LyricLine};
use crate::providers::{
    is_html_response, lines_look_corrupt, reqwest_to_http_resp, user_agent, HttpResponse,
    LyricResult, ProviderCooldown, TrackQuery,
};

pub const UNISON_SOURCE_LABEL: &str = "Unison";
pub const UNISON_URL: &str = "https://unison.betterlyrics.org";

fn extract_composer_songwriters(ttml_text: &str) -> Vec<String> {
    static RE: OnceLock<Regex> = OnceLock::new();
    if !ttml_text.contains("songwriter") {
        return Vec::new();
    }
    let re = RE.get_or_init(|| {
        Regex::new(r#"(?i)<composer:meta\s+[^>]*key=["']songwriter["'][^>]*value=["']([^"']+)["']"#)
            .unwrap()
    });
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for cap in re.captures_iter(ttml_text) {
        let name = cap.get(1).map(|m| m.as_str().trim()).unwrap_or("");
        if !name.is_empty() && seen.insert(name.to_lowercase()) {
            out.push(name.to_string());
        }
    }
    out
}

fn song_url(video_id: Option<&str>) -> String {
    match video_id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(vid) => format!("{UNISON_URL}/song/{}", percent_encode(vid)),
        None => UNISON_URL.to_string(),
    }
}

fn curator_url(key_id: Option<&str>) -> String {
    match key_id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(kid) => format!("{UNISON_URL}/curator/{}", percent_encode(kid)),
        None => UNISON_URL.to_string(),
    }
}

fn clean_submitter(raw: Option<&Value>) -> Value {
    let Some(obj) = raw.and_then(|v| v.as_object()) else {
        return Value::Null;
    };
    let display = obj
        .get("displayName")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let key_id = obj
        .get("keyId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if display.is_empty() && key_id.is_empty() {
        return Value::Null;
    }
    let avatar = obj
        .get("avatarUrl")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    json!({
        "id": if key_id.is_empty() { Value::Null } else { json!(key_id) },
        "username": if display.is_empty() { Value::Null } else { json!(display) },
        "avatar": avatar,
        "url": curator_url(Some(key_id)),
        "hasProfileBanner": false
    })
}

fn parse_plain_lyrics(text: &str) -> Vec<LyricLine> {
    text.lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| LyricLine {
            start_time_ms: 0.0,
            end_time_ms: 0.0,
            text: s.to_string(),
            words: Vec::new(),
            is_background: false,
            translation: None,
            transliteration: None,
            is_static: false,
        })
        .collect()
}

pub fn build_if_none_match(cached_entry: Option<&Value>) -> Option<String> {
    let entry = cached_entry?;
    let lines = entry.get("lines").and_then(|v| v.as_array())?;
    if lines.is_empty() {
        return None;
    }
    entry
        .get("etag")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn is_lookup_pending(resp: &HttpResponse) -> bool {
    resp.json()
        .and_then(|v| {
            v.get("code")
                .and_then(|c| c.as_str())
                .map(|s| s.trim().eq_ignore_ascii_case("LOOKUP_PENDING"))
        })
        .unwrap_or(false)
}

pub fn parse_response(
    resp: &HttpResponse,
    query: &TrackQuery,
    cached_entry: Option<&Value>,
    cooldown: &mut ProviderCooldown,
) -> Option<LyricResult> {
    if resp.status == 304 {
        let entry = cached_entry?;
        let lines: Vec<LyricLine> =
            serde_json::from_value(entry.get("lines")?.clone()).ok()?;
        if lines.is_empty() || lines_look_corrupt(&lines) {
            return None;
        }
        let syls = entry.get("syllables").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
        let timing = if syls > 0 { "Syllable" } else { "Line" };
        let new_etag = resp
            .header("ETag")
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| entry.get("etag").and_then(|v| v.as_str()))
            .unwrap_or("");
        let attr = entry
            .get("attribution")
            .cloned()
            .unwrap_or_else(|| json!({ "provider": "unison", "provider_label": UNISON_SOURCE_LABEL }));
        return Some(LyricResult {
            lines,
            source: UNISON_SOURCE_LABEL.to_string(),
            provider_id: "unison".to_string(),
            timing: timing.to_string(),
            syllables: syls,
            attribution: attr,
            track_id: query.spotify_track_id.clone(),
            extra_diag: if new_etag.is_empty() {
                json!({})
            } else {
                json!({ "etag": new_etag })
            },
        });
    }

    if resp.status == 404 {
        return None;
    }
    if resp.status == 503 && is_lookup_pending(resp) {
        return None;
    }
    if resp.status == 429 || resp.status == 503 {
        cooldown.trip_from_response(resp);
        return None;
    }
    if resp.status != 200 || is_html_response(resp) {
        return None;
    }

    let payload = resp.json()?;
    if !payload.get("success").and_then(|v| v.as_bool()).unwrap_or(false) {
        return None;
    }
    let data = payload.get("data")?.as_object()?;
    let raw_lyrics = data
        .get("lyrics")
        .and_then(|v| v.as_str())
        .map(|s| s.trim_start_matches('\u{feff}'))?;
    if raw_lyrics.trim().is_empty() {
        return None;
    }

    let fmt = data
        .get("format")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let sync_type = data
        .get("syncType")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();

    let mut songwriters = Vec::new();
    let mut is_lrc = false;
    let mut is_plain = false;

    let lines = if fmt == "ttml" || raw_lyrics.trim_start().starts_with("<tt") {
        let (parsed, meta) = parse_ttml(raw_lyrics, true);
        if !meta.error.is_empty() || parsed.is_empty() {
            return None;
        }
        songwriters = extract_composer_songwriters(raw_lyrics);
        parsed
    } else if fmt == "lrc" && sync_type != "plain" {
        let parsed = parse_lrc(raw_lyrics);
        if parsed.is_empty() {
            return None;
        }
        is_lrc = true;
        parsed
    } else if fmt == "plain" || sync_type == "plain" {
        let parsed = parse_plain_lyrics(raw_lyrics);
        if parsed.is_empty() {
            return None;
        }
        is_plain = true;
        parsed
    } else {
        return None;
    };

    if lines_look_corrupt(&lines) {
        return None;
    }

    let syls = if is_lrc || is_plain {
        0
    } else {
        count_syllables(&lines)
    };
    let timing = if is_plain {
        "Plain"
    } else if syls > 0 {
        "Syllable"
    } else {
        "Line"
    };

    let maker = clean_submitter(data.get("submitter"));
    let submitter_name = maker.get("username").and_then(|v| v.as_str());
    let submitter_url = maker.get("url").and_then(|v| v.as_str());
    let video_id = data.get("videoId").and_then(|v| v.as_str());
    let etag = resp.header("ETag").map(str::trim).unwrap_or("");

    let attribution = json!({
        "provider": "unison",
        "provider_label": UNISON_SOURCE_LABEL,
        "raw_source": "unison",
        "songwriters": songwriters,
        "maker": maker,
        "uploader": Value::Null,
        "url": song_url(video_id),
        "submitter_name": submitter_name,
        "submitter_url": submitter_url
    });

    Some(LyricResult {
        lines,
        source: UNISON_SOURCE_LABEL.to_string(),
        provider_id: "unison".to_string(),
        timing: timing.to_string(),
        syllables: syls,
        attribution,
        track_id: query.spotify_track_id.clone(),
        extra_diag: if etag.is_empty() {
            json!({})
        } else {
            json!({ "etag": etag })
        },
    })
}

pub async fn fetch_http(
    client: &reqwest::Client,
    query: &TrackQuery,
    cached_entry: Option<&Value>,
    cooldown: &mut ProviderCooldown,
) -> Option<LyricResult> {
    let song = if query.clean_title.is_empty() {
        &query.title
    } else {
        &query.clean_title
    };
    let artist = if query.primary_artist.is_empty() {
        &query.artist
    } else {
        &query.primary_artist
    };
    if song.trim().is_empty() || artist.trim().is_empty() {
        return None;
    }

    let mut params = vec![
        ("song", song.trim().to_string()),
        ("artist", artist.trim().to_string()),
    ];
    if let Some(ref alb) = query.album {
        if !alb.trim().is_empty() {
            params.push(("album", alb.trim().to_string()));
        }
    }
    if let Some(d) = query.duration_ms.filter(|&d| d > 0.0) {
        params.push(("duration", ((d / 1000.0).round() as i64).to_string()));
    }
    if let Some(ref isrc) = query.isrc {
        if !isrc.trim().is_empty() {
            params.push(("isrc", isrc.trim().to_string()));
        }
    }

    let mut req = client
        .get(format!("{UNISON_URL}/lyrics"))
        .header("User-Agent", user_agent())
        .timeout(Duration::from_secs(3))
        .query(&params);
    if let Some(etag) = build_if_none_match(cached_entry) {
        req = req.header("If-None-Match", etag);
    }

    let res = req.send().await.ok()?;
    let http_resp = reqwest_to_http_resp(res).await?;
    parse_response(&http_resp, query, cached_entry, cooldown)
}
