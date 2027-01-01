//! AMLL TTML DB keyless CDN provider matching `core/providers/amll.py`.
//!
//! Lazily downloads and ETag-refreshes `metadata/raw-lyrics-index.jsonl` (24h TTL),
//! parses it once on a blocking thread (`spawn_blocking`), and caches the indexed
//! map in memory inside `AmllIndexCache`.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::Mutex;

use crate::lyrics::ttml::parse_ttml;
use crate::lyrics::{count_syllables, extract_clean_metadata};
use crate::providers::{
    lines_look_corrupt, reqwest_to_http_resp, reqwest_to_http_resp_limited, user_agent,
    HttpResponse, LyricResult, ProviderCooldown, TrackQuery,
};
use crate::storage::save_atomic;

pub const AMLL_SOURCE_LABEL: &str = "AMLL TTML DB";
pub const AMLL_BASE_URL: &str = "https://cdn.jsdelivr.net/gh/amll-dev/amll-ttml-db@main";
pub const AMLL_REPO_URL: &str = "https://github.com/amll-dev/amll-ttml-db";
pub const AMLL_INDEX_FILENAME: &str = "amll_index.jsonl";
pub const AMLL_INDEX_META_FILENAME: &str = "amll_index.meta.json";
pub const AMLL_INDEX_TTL_S: f64 = 24.0 * 60.0 * 60.0;
pub const AMLL_INDEX_TIMEOUT_S: u64 = 5;
pub const AMLL_INDEX_MAX_BYTES: usize = 15 * 1024 * 1024; // 15 MiB

fn now_epoch_s() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

fn norm_key(text: &str) -> String {
    text.to_lowercase()
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c.is_whitespace() {
                c
            } else {
                ' '
            }
        })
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
pub struct IndexEntry {
    pub raw_file: String,
    pub albums: HashSet<String>,
    pub ts: u64,
}

pub type AmllIndexMap = HashMap<(String, String), Vec<IndexEntry>>;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct AmllIndexMeta {
    #[serde(default)]
    etag: String,
    #[serde(default)]
    fetched_at: f64,
}

#[derive(Default)]
struct AmllCacheState {
    map: Option<Arc<AmllIndexMap>>,
    loaded_at: f64,
}

#[derive(Clone)]
pub struct AmllIndexCache {
    dir: PathBuf,
    ttl_s: f64,
    state: Arc<Mutex<AmllCacheState>>,
}

impl AmllIndexCache {
    pub fn new(dir: PathBuf) -> Self {
        Self {
            dir,
            ttl_s: AMLL_INDEX_TTL_S,
            state: Arc::new(Mutex::new(AmllCacheState::default())),
        }
    }

    fn paths(&self) -> (PathBuf, PathBuf) {
        (
            self.dir.join(AMLL_INDEX_FILENAME),
            self.dir.join(AMLL_INDEX_META_FILENAME),
        )
    }

    fn read_meta(&self) -> AmllIndexMeta {
        let (_, meta_path) = self.paths();
        fs::read_to_string(meta_path)
            .ok()
            .and_then(|s| serde_json::from_str::<AmllIndexMeta>(&s).ok())
            .unwrap_or_default()
    }

    fn write_meta(&self, etag: &str, fetched_at: f64) {
        let (_, meta_path) = self.paths();
        if let Ok(raw) = serde_json::to_string(&AmllIndexMeta {
            etag: etag.to_string(),
            fetched_at,
        }) {
            let _ = save_atomic(&meta_path, &raw);
        }
    }

    async fn get_index(
        &self,
        client: &reqwest::Client,
        cooldown: &mut ProviderCooldown,
    ) -> Arc<AmllIndexMap> {
        let mut guard = self.state.lock().await;
        let now = now_epoch_s();

        // Fast path: in-memory index is still fresh.
        if let Some(ref map) = guard.map {
            if (now - guard.loaded_at) < self.ttl_s {
                return map.clone();
            }
        }

        let (index_path, _) = self.paths();
        let meta = self.read_meta();
        let etag = meta.etag.trim().to_string();

        // Disk cache exists and is fresh: parse once off the Tokio worker thread.
        if index_path.exists() && (now - meta.fetched_at) < self.ttl_s {
            let p = index_path.clone();
            if let Ok(Ok(parsed)) =
                tokio::task::spawn_blocking(move || fs::read_to_string(p).map(|s| parse_index(&s)))
                    .await
            {
                let arc = Arc::new(parsed);
                guard.map = Some(arc.clone());
                guard.loaded_at = if meta.fetched_at > 0.0 {
                    meta.fetched_at
                } else {
                    now
                };
                return arc;
            }
        }

        // Refresh over HTTP using If-None-Match when we have a cached ETag.
        let url = format!("{AMLL_BASE_URL}/metadata/raw-lyrics-index.jsonl");
        let mut req = client
            .get(url)
            .header("User-Agent", user_agent())
            .timeout(Duration::from_secs(AMLL_INDEX_TIMEOUT_S));
        if !etag.is_empty() && index_path.exists() {
            req = req.header("If-None-Match", &etag);
        }

        if let Ok(res) = req.send().await {
            if let Some(resp) = reqwest_to_http_resp_limited(res, AMLL_INDEX_MAX_BYTES).await {
                if resp.status == 304 && index_path.exists() {
                    self.write_meta(&etag, now);
                    if let Some(existing) = guard.map.clone() {
                        guard.loaded_at = now;
                        return existing;
                    }
                    let p = index_path.clone();
                    if let Ok(Ok(parsed)) = tokio::task::spawn_blocking(move || {
                        fs::read_to_string(p).map(|s| parse_index(&s))
                    })
                    .await
                    {
                        let arc = Arc::new(parsed);
                        guard.map = Some(arc.clone());
                        guard.loaded_at = now;
                        return arc;
                    }
                } else if resp.status == 200 && !resp.body_text.trim().is_empty() {
                    let new_etag = resp
                        .header("ETag")
                        .map(|s| s.trim().to_string())
                        .unwrap_or_default();
                    let body = resp.body_text;
                    let idx_p = index_path.clone();
                    let meta_dir = self.dir.clone();
                    let etag_c = new_etag.clone();
                    let parsed = tokio::task::spawn_blocking(move || {
                        let _ = save_atomic(&idx_p, &body);
                        if let Ok(raw) = serde_json::to_string(&AmllIndexMeta {
                            etag: etag_c,
                            fetched_at: now,
                        }) {
                            let _ = save_atomic(&meta_dir.join(AMLL_INDEX_META_FILENAME), &raw);
                        }
                        parse_index(&body)
                    })
                    .await
                    .unwrap_or_default();
                    let arc = Arc::new(parsed);
                    guard.map = Some(arc.clone());
                    guard.loaded_at = now;
                    return arc;
                } else if resp.status == 429 || resp.status == 503 {
                    cooldown.trip_from_response(&resp);
                }
            }
        }

        // Graceful offline fallback: use whatever is already on disk.
        if let Some(existing) = guard.map.clone() {
            guard.loaded_at = now;
            return existing;
        }
        if index_path.exists() {
            let p = index_path.clone();
            if let Ok(Ok(parsed)) =
                tokio::task::spawn_blocking(move || fs::read_to_string(p).map(|s| parse_index(&s)))
                    .await
            {
                let arc = Arc::new(parsed);
                guard.map = Some(arc.clone());
                guard.loaded_at = now;
                return arc;
            }
        }

        let empty = Arc::new(HashMap::new());
        guard.map = Some(empty.clone());
        guard.loaded_at = now;
        empty
    }
}

pub fn parse_index(jsonl_text: &str) -> AmllIndexMap {
    let mut map: AmllIndexMap = HashMap::new();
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
        let ts = raw_ts(raw_file);
        for n in &names {
            for a in &artists {
                let (ct, pa, _) = extract_clean_metadata(n, a);
                let ek = (norm_key(&ct), norm_key(&pa));
                if !ek.0.is_empty() && !ek.1.is_empty() {
                    map.entry(ek).or_default().push(IndexEntry {
                        raw_file: raw_file.to_string(),
                        albums: albums.clone(),
                        ts,
                    });
                }
            }
        }
    }
    map
}

pub fn lookup_in_map(map: &AmllIndexMap, query: &TrackQuery) -> Option<String> {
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
    index_cache: &AmllIndexCache,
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

    let index = index_cache.get_index(client, cooldown).await;
    if cooldown.active() && index.is_empty() {
        return None;
    }
    let raw_file = lookup_in_map(&index, query)?;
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

#[allow(dead_code)]
pub fn amll_index_path(data_dir: &Path) -> PathBuf {
    data_dir.join(AMLL_INDEX_FILENAME)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_index_and_prefers_matching_album_then_newest_ts() {
        let jsonl = r#"
{"rawLyricFile":"100-old.ttml","metadata":[["musicName",["Starboy"]],["artists",["The Weeknd"]],["album",["Other"]]]}
{"rawLyricFile":"200-new.ttml","metadata":[["musicName",["Starboy"]],["artists",["The Weeknd"]],["album",["Starboy"]]]}
{"rawLyricFile":"300-newest-other.ttml","metadata":[["musicName",["Starboy"]],["artists",["The Weeknd"]],["album",["Compilation"]]]}
"#;
        let map = parse_index(jsonl);
        let mut q = TrackQuery {
            title: "Starboy".to_string(),
            artist: "The Weeknd".to_string(),
            clean_title: "Starboy".to_string(),
            primary_artist: "The Weeknd".to_string(),
            album: Some("Starboy".to_string()),
            duration_ms: None,
            spotify_track_id: None,
            isrc: None,
            cache_key: String::new(),
        };
        assert_eq!(lookup_in_map(&map, &q).as_deref(), Some("200-new.ttml"));

        q.album = None;
        assert_eq!(
            lookup_in_map(&map, &q).as_deref(),
            Some("300-newest-other.ttml")
        );
    }

    #[tokio::test]
    async fn caches_fresh_disk_index_in_memory() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("paprika_amll_{}_{nanos}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let line = r#"{"rawLyricFile":"123-test.ttml","metadata":[["musicName",["Hello"]],["artists",["Adele"]]]}"#;
        fs::write(dir.join(AMLL_INDEX_FILENAME), line).unwrap();
        let cache = AmllIndexCache::new(dir.clone());
        cache.write_meta("\"abc\"", now_epoch_s());

        let client = reqwest::Client::new();
        let mut cd = ProviderCooldown::new(30.0);
        let idx1 = cache.get_index(&client, &mut cd).await;
        assert!(!idx1.is_empty());

        // Delete disk file; second lookup must still hit the in-memory cache.
        let _ = fs::remove_file(dir.join(AMLL_INDEX_FILENAME));
        let idx2 = cache.get_index(&client, &mut cd).await;
        assert!(Arc::ptr_eq(&idx1, &idx2));
        let _ = fs::remove_dir_all(&dir);
    }
}
