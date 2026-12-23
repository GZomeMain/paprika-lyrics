//! LRCLIB line-synced fallback provider matching `core/lyrics.py:fetch_lrclib`.

use std::time::Duration;

use serde_json::{json, Value};

use crate::lyrics::parser::parse_lrc;
use crate::providers::{reqwest_to_http_resp, user_agent, LyricResult, TrackQuery};

pub async fn fetch_http(client: &reqwest::Client, query: &TrackQuery) -> Option<LyricResult> {
    let title = if query.clean_title.is_empty() {
        query.title.trim()
    } else {
        query.clean_title.trim()
    };
    let artist = if query.primary_artist.is_empty() {
        query.artist.trim()
    } else {
        query.primary_artist.trim()
    };
    if title.is_empty() || artist.is_empty() {
        return None;
    }

    // Tier 1: exact /api/get
    if let Ok(res) = client
        .get("https://lrclib.net/api/get")
        .header("User-Agent", user_agent())
        .timeout(Duration::from_secs(3))
        .query(&[("track_name", title), ("artist_name", artist)])
        .send()
        .await
    {
        if let Some(resp) = reqwest_to_http_resp(res).await {
            if resp.status == 200 {
                if let Some(data) = resp.json() {
                    if let Some(lrc) = data.get("syncedLyrics").and_then(|v| v.as_str()) {
                        let lines = parse_lrc(lrc);
                        if !lines.is_empty() {
                            return Some(LyricResult {
                                lines,
                                source: "LRCLIB".to_string(),
                                provider_id: "lrclib".to_string(),
                                timing: "Line".to_string(),
                                syllables: 0,
                                attribution: json!({
                                    "provider": "lrclib",
                                    "provider_label": "LRCLIB",
                                    "raw_source": "LRCLIB",
                                    "songwriters": [],
                                    "maker": Value::Null,
                                    "uploader": Value::Null,
                                    "url": "https://lrclib.net"
                                }),
                                track_id: query.spotify_track_id.clone(),
                                extra_diag: json!({}),
                            });
                        }
                    }
                }
            }
        }
    }

    // Tier 2: /api/search sorted by duration closeness
    let mut params = vec![
        ("track_name", title.to_string()),
        ("artist_name", artist.to_string()),
    ];
    let target_s = query.duration_ms.filter(|&d| d > 0.0).map(|d| d / 1000.0);
    if let Some(ts) = target_s {
        params.push(("duration", (ts.round() as i64).to_string()));
    }
    let res = client
        .get("https://lrclib.net/api/search")
        .header("User-Agent", user_agent())
        .timeout(Duration::from_secs(3))
        .query(&params)
        .send()
        .await
        .ok()?;
    let resp = reqwest_to_http_resp(res).await?;
    if resp.status != 200 {
        return None;
    }
    let arr = resp.json()?.as_array()?.clone();
    let mut cands: Vec<&Value> = arr
        .iter()
        .filter(|v| {
            v.get("syncedLyrics")
                .and_then(|s| s.as_str())
                .map(|s| !s.trim().is_empty())
                .unwrap_or(false)
        })
        .collect();
    if let Some(ts) = target_s {
        cands.sort_by(|a, b| {
            let da = a
                .get("duration")
                .and_then(|v| v.as_f64())
                .map(|d| (d - ts).abs())
                .unwrap_or(f64::INFINITY);
            let db = b
                .get("duration")
                .and_then(|v| v.as_f64())
                .map(|d| (d - ts).abs())
                .unwrap_or(f64::INFINITY);
            da.total_cmp(&db)
        });
    }
    for item in cands {
        if let Some(lrc) = item.get("syncedLyrics").and_then(|v| v.as_str()) {
            let lines = parse_lrc(lrc);
            if !lines.is_empty() {
                return Some(LyricResult {
                    lines,
                    source: "LRCLIB".to_string(),
                    provider_id: "lrclib".to_string(),
                    timing: "Line".to_string(),
                    syllables: 0,
                    attribution: json!({
                        "provider": "lrclib",
                        "provider_label": "LRCLIB",
                        "raw_source": "LRCLIB",
                        "songwriters": [],
                        "maker": Value::Null,
                        "uploader": Value::Null,
                        "url": "https://lrclib.net"
                    }),
                    track_id: query.spotify_track_id.clone(),
                    extra_diag: json!({}),
                });
            }
        }
    }
    None
}
