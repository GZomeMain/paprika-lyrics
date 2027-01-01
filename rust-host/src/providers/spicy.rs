//! Spicy Lyrics v1 API provider (requires publishable `sl_pk_` key).

use std::time::Duration;

use serde_json::{json, Value};

use crate::lyrics::parser::parse_spicy_body;
use crate::providers::{
    is_html_response, lines_look_corrupt, reqwest_to_http_resp, user_agent, LyricResult,
    ProviderCooldown, TrackQuery,
};

pub const SPICY_API_BASE: &str = "https://api.spicylyrics.org/v1/lyrics";

pub async fn fetch_http(
    client: &reqwest::Client,
    query: &TrackQuery,
    api_key: &str,
    cooldown: &mut ProviderCooldown,
) -> Option<LyricResult> {
    let key = api_key.trim();
    if key.is_empty() || !key.starts_with("sl_pk_") {
        return None;
    }
    let tid = query.spotify_track_id.as_deref()?.trim();
    if tid.is_empty() {
        return None;
    }

    let res = client
        .get(format!("{SPICY_API_BASE}/{tid}"))
        .header("User-Agent", user_agent())
        .header("Authorization", format!("Bearer {key}"))
        .timeout(Duration::from_secs(3))
        .send()
        .await
        .ok()?;
    let resp = reqwest_to_http_resp(res).await?;
    if matches!(resp.status, 429 | 503) {
        cooldown.trip_from_response(&resp);
        return None;
    }
    if resp.status != 200 || is_html_response(&resp) {
        return None;
    }
    let payload = resp.json()?;
    let (lines, syls) = parse_spicy_body(&payload);
    if lines.is_empty() || lines_look_corrupt(&lines) {
        return None;
    }
    let timing = if lines.iter().all(|l| l.is_static) {
        "Static"
    } else if syls > 0 {
        "Syllable"
    } else {
        "Line"
    };
    Some(LyricResult {
        lines,
        source: "Spicy Lyrics".to_string(),
        provider_id: "spicy".to_string(),
        timing: timing.to_string(),
        syllables: syls,
        attribution: json!({
            "provider": "spicy",
            "provider_label": "Spicy Lyrics",
            "raw_source": "spicy_lyrics",
            "songwriters": [],
            "maker": Value::Null,
            "uploader": Value::Null,
            "url": "https://spicylyrics.org"
        }),
        track_id: Some(tid.to_string()),
        extra_diag: json!({}),
    })
}
