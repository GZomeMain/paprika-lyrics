//! Better Lyrics (TTML) and Better Lyrics Portato (QQ QRC) providers.

use std::time::Duration;

use serde_json::json;

use crate::lyrics::parser::parse_qrc;
use crate::lyrics::ttml::parse_ttml;
use crate::lyrics::count_syllables;
use crate::providers::{
    is_html_response, lines_look_corrupt, reqwest_to_http_resp, user_agent, HttpResponse,
    LyricResult, ProviderCooldown, TrackQuery,
};

pub const BETTER_LYRICS_SOURCE_LABEL: &str = "Better Lyrics";
pub const BETTER_LYRICS_URL: &str = "https://api.betterlyrics.org";
pub const BETTER_LYRICS_FALLBACK_URL: &str = "https://lyrics-api.boidu.dev";
pub const BETTER_LYRICS_PORTATO_SOURCE_LABEL: &str = "Better Lyrics Portato";

pub fn parse_ttml_response(
    resp: &HttpResponse,
    query: &TrackQuery,
    cooldown: &mut ProviderCooldown,
) -> Option<LyricResult> {
    if matches!(resp.status, 401 | 404 | 422) {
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
    let raw_ttml = payload.get("ttml").and_then(|v| v.as_str())?;
    if raw_ttml.trim().is_empty() {
        return None;
    }
    let (lines, meta) = parse_ttml(raw_ttml.trim_start_matches('\u{feff}'), true);
    if !meta.error.is_empty() || lines.is_empty() || lines_look_corrupt(&lines) {
        return None;
    }
    let syls = count_syllables(&lines);
    Some(LyricResult {
        lines,
        source: BETTER_LYRICS_SOURCE_LABEL.to_string(),
        provider_id: "better_lyrics".to_string(),
        timing: if syls > 0 { "Syllable" } else { "Line" }.to_string(),
        syllables: syls,
        attribution: json!({
            "provider": "better_lyrics",
            "provider_label": BETTER_LYRICS_SOURCE_LABEL,
            "raw_source": "better_lyrics",
            "songwriters": [],
            "maker": serde_json::Value::Null,
            "uploader": serde_json::Value::Null,
            "url": "https://betterlyrics.org"
        }),
        track_id: query.spotify_track_id.clone(),
        extra_diag: json!({}),
    })
}

pub fn parse_portato_response(
    resp: &HttpResponse,
    query: &TrackQuery,
    cooldown: &mut ProviderCooldown,
) -> Option<LyricResult> {
    if matches!(resp.status, 401 | 404 | 422) {
        return None;
    }
    if resp.status == 429 || resp.status == 503 {
        cooldown.trip_from_response(resp);
        return None;
    }
    if resp.status != 200 || is_html_response(resp) {
        return None;
    }

    let (lines, ok) = if let Some(payload) = resp.json() {
        if let Some(ttml) = payload.get("ttml").and_then(|v| v.as_str()) {
            let (l, m) = parse_ttml(ttml.trim_start_matches('\u{feff}'), true);
            (l, m.error.is_empty())
        } else if let Some(qrc) = payload.get("qrc").and_then(|v| v.as_str()) {
            (parse_qrc(qrc), true)
        } else if let Some(raw) = payload
            .get("lyrics")
            .or_else(|| payload.get("lyric"))
            .and_then(|v| v.as_str())
        {
            if raw.trim_start().starts_with("<tt") {
                let (l, m) = parse_ttml(raw.trim_start_matches('\u{feff}'), true);
                (l, m.error.is_empty())
            } else {
                (parse_qrc(raw), true)
            }
        } else {
            (Vec::new(), false)
        }
    } else {
        (parse_qrc(&resp.body_text), true)
    };

    if !ok || lines.is_empty() || lines_look_corrupt(&lines) {
        return None;
    }
    let syls = count_syllables(&lines);
    Some(LyricResult {
        lines,
        source: BETTER_LYRICS_PORTATO_SOURCE_LABEL.to_string(),
        provider_id: "better_lyrics_portato".to_string(),
        timing: if syls > 0 { "Syllable" } else { "Line" }.to_string(),
        syllables: syls,
        attribution: json!({
            "provider": "better_lyrics_portato",
            "provider_label": BETTER_LYRICS_PORTATO_SOURCE_LABEL,
            "raw_source": "better_lyrics_portato",
            "songwriters": [],
            "maker": serde_json::Value::Null,
            "uploader": serde_json::Value::Null,
            "url": "https://betterlyrics.org"
        }),
        track_id: query.spotify_track_id.clone(),
        extra_diag: json!({}),
    })
}

pub async fn fetch_ttml_http(
    client: &reqwest::Client,
    query: &TrackQuery,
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
        ("s", song.trim().to_string()),
        ("a", artist.trim().to_string()),
    ];
    if let Some(ref alb) = query.album {
        if !alb.trim().is_empty() {
            params.push(("al", alb.trim().to_string()));
        }
    }
    if let Some(d) = query.duration_ms.filter(|&d| d > 0.0) {
        params.push(("d", ((d / 1000.0).round() as i64).to_string()));
    }

    for base in [BETTER_LYRICS_URL, BETTER_LYRICS_FALLBACK_URL] {
        let Ok(res) = client
            .get(format!("{base}/getLyrics"))
            .header("User-Agent", user_agent())
            .timeout(Duration::from_secs(3))
            .query(&params)
            .send()
            .await
        else {
            continue;
        };
        let Some(http_resp) = reqwest_to_http_resp(res).await else {
            continue;
        };
        if let Some(hit) = parse_ttml_response(&http_resp, query, cooldown) {
            return Some(hit);
        }
        if cooldown.active() || matches!(http_resp.status, 401 | 404 | 422) {
            return None;
        }
    }
    None
}

pub async fn fetch_portato_http(
    client: &reqwest::Client,
    query: &TrackQuery,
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
    let res = client
        .get(format!("{BETTER_LYRICS_FALLBACK_URL}/qq/getLyrics"))
        .header("User-Agent", user_agent())
        .timeout(Duration::from_secs(3))
        .query(&[("s", song.trim()), ("a", artist.trim())])
        .send()
        .await
        .ok()?;
    let http_resp = reqwest_to_http_resp(res).await?;
    parse_portato_response(&http_resp, query, cooldown)
}
