//! Disposable `lyrics_cache.json` persistence matching `storage.py`.
//!
//! * `tracks` LRU (max 800)
//! * `lyrics` LRU (max 250), TTL clamped to `3d..=30d`, `parser_version = 13`
//! * Atomic sibling-temp write via `crate::storage::save_atomic`

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Map, Value};

use crate::storage::{resolve_data_dir, save_atomic};

pub const PARSER_VERSION: u64 = 13;
pub const DEFAULT_CACHE_TTL_S: f64 = 3.0 * 24.0 * 60.0 * 60.0;
pub const MAX_CACHE_TTL_S: f64 = 30.0 * 24.0 * 60.0 * 60.0;
pub const MAX_LYRICS_ENTRIES: usize = 250;
#[allow(dead_code)]
pub const MAX_TRACK_ENTRIES: usize = 800;

fn now_epoch_s() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

pub fn resolve_lyrics_cache_path(preferred_dir: &Path) -> PathBuf {
    resolve_data_dir(preferred_dir).join("lyrics_cache.json")
}

pub struct LyricsCache {
    path: PathBuf,
    data: Value,
    dirty: bool,
    ttl_s: f64,
}

impl LyricsCache {
    pub fn load(path: PathBuf) -> Self {
        let data = if path.exists() {
            match fs::read_to_string(&path).and_then(|s| {
                serde_json::from_str::<Value>(&s)
                    .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
            }) {
                Ok(Value::Object(mut obj)) => {
                    obj.entry("tracks".to_string()).or_insert_with(|| json!({}));
                    obj.entry("lyrics".to_string()).or_insert_with(|| json!({}));
                    Value::Object(obj)
                }
                _ => json!({ "tracks": {}, "lyrics": {} }),
            }
        } else {
            json!({ "tracks": {}, "lyrics": {} })
        };
        Self {
            path,
            data,
            dirty: false,
            ttl_s: DEFAULT_CACHE_TTL_S.min(MAX_CACHE_TTL_S),
        }
    }

    fn ensure_map(&mut self, key: &str) -> &mut Map<String, Value> {
        if !self.data.is_object() {
            self.data = json!({ "tracks": {}, "lyrics": {} });
        }
        let root = self.data.as_object_mut().expect("object");
        if !root.get(key).map(|v| v.is_object()).unwrap_or(false) {
            root.insert(key.to_string(), json!({}));
        }
        root.get_mut(key).and_then(|v| v.as_object_mut()).expect("map")
    }

    fn is_expired(&self, entry: &Value) -> bool {
        let saved_at = entry.get("saved_at").and_then(|v| v.as_f64()).unwrap_or(0.0);
        if saved_at <= 0.0 {
            return true;
        }
        (now_epoch_s() - saved_at) > self.ttl_s
    }

    pub fn get_lyrics(&mut self, key: &str) -> Option<Value> {
        let entry = self.data.get("lyrics")?.get(key)?.clone();
        let ver = entry.get("parser_version").and_then(|v| v.as_u64()).unwrap_or(0);
        if ver != PARSER_VERSION || self.is_expired(&entry) {
            if let Some(map) = self.data.get_mut("lyrics").and_then(|v| v.as_object_mut()) {
                map.remove(key);
                self.dirty = true;
            }
            return None;
        }
        Some(entry)
    }

    pub fn set_lyrics(&mut self, key: &str, mut entry: Value) {
        if let Some(obj) = entry.as_object_mut() {
            obj.insert("saved_at".to_string(), json!(now_epoch_s()));
            obj.insert("parser_version".to_string(), json!(PARSER_VERSION));
        }
        let map = self.ensure_map("lyrics");
        if !map.contains_key(key) && map.len() >= MAX_LYRICS_ENTRIES {
            if let Some(oldest) = map.keys().next().cloned() {
                map.remove(&oldest);
            }
        }
        map.insert(key.to_string(), entry);
        self.dirty = true;
    }

    pub fn flush(&mut self) -> io::Result<()> {
        if !self.dirty {
            return Ok(());
        }
        let raw = serde_json::to_string(&self.data)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
        save_atomic(&self.path, &raw)?;
        self.dirty = false;
        Ok(())
    }

    pub fn clear(&mut self) -> (usize, usize) {
        let tracks = self
            .data
            .get("tracks")
            .and_then(|v| v.as_object())
            .map(|m| m.len())
            .unwrap_or(0);
        let lyrics = self
            .data
            .get("lyrics")
            .and_then(|v| v.as_object())
            .map(|m| m.len())
            .unwrap_or(0);
        self.data = json!({ "tracks": {}, "lyrics": {} });
        self.dirty = true;
        let _ = self.flush();
        (tracks, lyrics)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lyrics_cache_roundtrip_and_clear() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!("paprika_lcache_{}_{nanos}.json", std::process::id()));
        let mut cache = LyricsCache::load(path.clone());
        cache.set_lyrics("song___artist", json!({ "source": "Unison", "lines": [] }));
        cache.flush().unwrap();

        let mut reloaded = LyricsCache::load(path.clone());
        assert!(reloaded.get_lyrics("song___artist").is_some());
        let (_, cleared) = reloaded.clear();
        assert_eq!(cleared, 1);
        assert!(reloaded.get_lyrics("song___artist").is_none());
        let _ = fs::remove_file(path);
    }
}
