//! AMLL TTML DB keyless CDN provider matching `core/providers/amll.py`.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::time::Duration;

use serde_json::{json, Value};

use crate::lyrics::ttml::parse_ttml;
use crate::lyrics::{count_syllables, extract_clean_metadata};
use crate::providers::{
    lines_look_corrupt, reqwest_to_http_resp, user_agent, HttpResponse, LyricResult,
    ProviderCooldown, TrackQuery,
};

pub const AMLL_SOURCE_LABEL: &str = "AMLL TTML DB";
pub const AMLL_BASE_URL: &str = "https://cdn.jsdelivr.net/gh/amll-dev/amll-ttml-db@main";
pub const AMLL_REPO_URL: &str = "https://github.com/amll-dev/amll-ttml-db";

fn norm_key(text: &str) -> String {
    text.to_lowercase()
        .chars()
        .map(|c| if c.is_alphanumeric() || c.is_whitespace() { c } else { ' ' })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn raw_ts(raw_file: &str) -> u64 {
    raw_file
        .split('-')
        .next()
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0)
}

#[derive(Debug, Clone)]
struct IndexEntry {
    raw_file: String,
    albums: HashSet<String>,
    ts: u64,
}

fn find_in_index(jsonl_text: &str, query: &TrackQuery) -> Option<String> {
    let (want_t, want_a, _) = extract_clean_metadata(
        if query.clean_title.is_empty() {
            &query.title
        } else {
            &query.clean_title
        },
        if query.primary_artist.is_empty() {
            &query.artist
        } else {
            &query.primary_artist
        },
    );
    let key = (norm_key(&want_t), norm_key(&want_a));
    if key.0.is_empty() || key.1.is_empty() {
        return None;
    }
    let want_album = query.album.as_deref().map(norm_key).unwrap_or_default();

    let mut map: HashMap<(String, String), Vec<IndexEntry>> = HashMap::new();
    for line in jsonl_text.lines() {
        let Ok(obj) = serde_json::from_str::<Value>(line.trim()) else {
            continue;
        };
        let raw_file = obj
            .get("rawLyricFile")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        if raw_file.is_empty() {
            continue;
        }
        let Some(meta_arr) = obj.get("metadata").and_then(|v| v.as_array()) else {
            continue;
        };
        let mut names = Vec::new();
        let mut artists = Vec::new();
        let mut albums = HashSet::new();
        for pair in meta_arr {
            let Some(p) = pair.as_array() else { continue };
            if p.len() < 2 {
                continue;
            }
            let k = p[0].as_str().unwrap_or("");
            let Some(vals) = p[1].as_array() else { continue };
            for v in vals.iter().filter_map(|x| x.as_str()).map(str::trim) {
                if v.is_empty() {
                    continue;
                }
                match k {
                    "musicName" => names.push(v.to_string()),
                    "artists" => artists.push(v.to_string()),
                    "album" => {
                        let na = norm_key(v);
                        if !na.is_empty() {
                            albums.insert(na);
                        }
                    }
                    _ => {}
                }
            }
        }
        for n in &names {
            for a in &artists {
                let (ct, pa, _) = extract_clean_metadata(n, a);
                let ek = (norm_key(&ct), norm_key(&pa));
                if !ek.0.is_empty() && !ek.1.is_empty() {
                    map.entry(ek).or_default().push(IndexEntry {
                        raw_file: raw_file.to_string(),
                        albums: albums.clone(),
                        ts: raw_ts(raw_file),
                    });
                }
            }
        }
    }

    let cands = map.get(&key)?;
    cands
        .iter()
        .max_by_key(|e| {
            let alb_hit = if !want_album.is_empty() && e.albums.contains(&want_album) {
                1u8
            } else {
                0u8
            };
            (alb_hit, e.ts)
        })
        .map(|e| e.raw_file.clone())
}

fn parse_ttml_resp(
    resp: &HttpResponse,
    fallback_tid: Option<&str>,
    cooldown: &mut ProviderCooldown,
) -> Option<LyricResult> {
    if resp.status == 404 {
        return None;
    }
    if resp.status == 429 || resp.status == 503 {
        cooldown.trip_from_response(resp);
        return None;
    }
    if resp.status != 200 || resp.body_text.trim().is_empty() {
        return None;
    }
    let (lines, meta) = parse_ttml(resp.body_text.trim_start_matches('\u{feff}'), false);
    if !meta.error.is_empty() || lines.is_empty() || lines_look_corrupt(&lines) {
        return None;
    }
    let syls = count_syllables(&lines);
    let tid = if meta.spotify_id.is_empty() {
        fallback_tid.map(str::to_string)
    } else {
        Some(meta.spotify_id)
    };
    Some(LyricResult {
        lines,
        source: AMLL_SOURCE_LABEL.to_string(),
        provider_id: "amll".to_string(),
        timing: if syls > 0 { "Syllable" } else { "Line" }.to_string(),
        syllables: syls,
        attribution: json!({
            "provider": "amll",
            "provider_label": AMLL_SOURCE_LABEL,
            "raw_source": "amll-ttml-db",
            "songwriters": [],
            "maker": Value::Null,
            "uploader": Value::Null,
            "url": AMLL_REPO_URL
        }),
        track_id: tid,
        extra_diag: json!({}),
    })
}

pub async fn fetch_http(
    client: &reqwest::Client,
    query: &TrackQuery,
    data_dir: &Path,
    cooldown: &mut ProviderCooldown,
) -> Option<LyricResult> {
    if let Some(ref tid) = query.spotify_track_id {
        if !tid.trim().is_empty() {
            let url = format!("{AMLL_BASE_URL}/spotify-lyrics/{}.ttml", tid.trim());
            if let Ok(res) = client
                .get(url)
                .header("User-Agent", user_agent())
                .timeout(Duration::from_secs(3))
                .send()
                .await
            {
                if let Some(resp) = reqwest_to_http_resp(res).await {
                    if let Some(hit) = parse_ttml_resp(&resp, Some(tid), cooldown) {
                        return Some(hit);
                    }
                    if cooldown.active() {
                        return None;
                    }
                }
            }
        }
    }

    // Fallback to local `amll_index.jsonl` if present (refreshing lazily is optional)
    let index_path = data_dir.join("amll_index.jsonl");
    let jsonl = fs::read_to_string(&index_path).ok()?;
    let raw_file = find_in_index(&jsonl, query)?;
    let url = format!("{AMLL_BASE_URL}/raw-lyrics/{raw_file}");
    let res = client
        .get(url)
        .header("User-Agent", user_agent())
        .timeout(Duration::from_secs(3))
        .send()
        .await
        .ok()?;
    let resp = reqwest_to_http_resp(res).await?;
    parse_ttml_resp(&resp, query.spotify_track_id.as_deref(), cooldown)
}
