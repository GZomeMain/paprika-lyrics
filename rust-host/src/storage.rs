//! Atomic durable `user_state.json` storage matching `storage.py`.
//!
//! * Path resolution: `<repo>/user_state.json` if writable, otherwise
//!   `%LOCALAPPDATA%\PaprikaLyrics\user_state.json` (fallback `%APPDATA%` / home).
//! * Atomic write: unique sibling temp file -> `write_all` + `sync_all` -> drop
//!   handle -> `fs::rename` with a 3-attempt / 15ms retry for transient Windows
//!   sharing violations / AV locks.
//! * Corrupt JSON recovery: copy corrupt file to `<filename>.corrupt.bak` before
//!   resetting to defaults.

use serde_json::{json, Map, Value};
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const MAX_LATENCY_ENTRIES: usize = 800;
const RENAME_MAX_ATTEMPTS: usize = 3;
const RENAME_RETRY_DELAY: Duration = Duration::from_millis(15);

static TMP_COUNTER: AtomicU64 = AtomicU64::new(1);

pub fn default_state() -> Value {
    json!({
        "latency_ms": {},
        "window": {},
        "ttml": { "files": {}, "bindings": {} },
        "settings": {},
        "customization": {
            "state": {},
            "presets": {},
            "active_preset_id": "default"
        }
    })
}

fn is_writable_dir(dir: &Path) -> bool {
    if fs::create_dir_all(dir).is_err() {
        return false;
    }
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let probe = dir.join(format!(".write-probe-{}-{nonce}", std::process::id()));
    let ok = File::create(&probe).and_then(|mut f| f.write_all(b"")).is_ok();
    let _ = fs::remove_file(&probe);
    ok
}

/// Resolves a Windows system executable under `%SystemRoot%` (default `C:\Windows`)
/// to prevent binary planting / CWD hijacking from bare executable names.
pub fn system_binary_path(rel: &str) -> PathBuf {
    let root = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    root.join(rel)
}

pub fn app_data_fallback_dir() -> PathBuf {
    if let Some(root) = std::env::var_os("LOCALAPPDATA").or_else(|| std::env::var_os("APPDATA")) {
        return PathBuf::from(root).join("PaprikaLyrics");
    }
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(|h| PathBuf::from(h).join(".paprika-lyrics"))
        .unwrap_or_else(|| PathBuf::from("."))
}

pub fn resolve_data_dir(preferred: &Path) -> PathBuf {
    if is_writable_dir(preferred) {
        return preferred.to_path_buf();
    }
    let fallback = app_data_fallback_dir();
    if is_writable_dir(&fallback) {
        return fallback;
    }
    preferred.to_path_buf()
}

#[allow(dead_code)]
pub fn resolve_user_state_path(preferred_dir: &Path) -> PathBuf {
    resolve_data_dir(preferred_dir).join("user_state.json")
}

pub fn backup_corrupt_file(path: &Path) -> Option<PathBuf> {
    let name = path.file_name()?.to_string_lossy();
    let backup_path = path.with_file_name(format!("{name}.corrupt.bak"));
    match fs::copy(path, &backup_path) {
        Ok(_) => Some(backup_path),
        Err(err) => {
            eprintln!("[storage] Failed to back up corrupt file {}: {err}", path.display());
            None
        }
    }
}

pub fn save_atomic(target_path: &Path, raw_json: &str) -> io::Result<()> {
    if let Some(parent) = target_path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    let stem = target_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("state");
    let seq = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp_name = format!(".{stem}.{}-{seq}-{nanos}.tmp", std::process::id());
    let tmp_path = target_path.with_file_name(tmp_name);

    let write_res = (|| -> io::Result<()> {
        let mut f = File::create(&tmp_path)?;
        f.write_all(raw_json.as_bytes())?;
        f.flush()?;
        f.sync_all()?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    let mut last_err = None;
    for attempt in 0..RENAME_MAX_ATTEMPTS {
        match fs::rename(&tmp_path, target_path) {
            Ok(()) => return Ok(()),
            Err(err) => {
                last_err = Some(err);
                if attempt + 1 < RENAME_MAX_ATTEMPTS {
                    thread::sleep(RENAME_RETRY_DELAY);
                }
            }
        }
    }

    let _ = fs::remove_file(&tmp_path);
    Err(last_err.unwrap_or_else(|| io::Error::other("atomic rename failed")))
}

pub struct UserStateStore {
    path: PathBuf,
    data: Value,
    dirty: bool,
}

impl UserStateStore {
    pub fn load(path: PathBuf) -> Self {
        let data = Self::read_or_recover(&path);
        Self {
            path,
            data,
            dirty: false,
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    fn read_or_recover(path: &Path) -> Value {
        let mut defaults = default_state();
        if !path.exists() {
            return defaults;
        }
        match fs::read_to_string(path).and_then(|s| {
            serde_json::from_str::<Value>(&s)
                .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
        }) {
            Ok(Value::Object(mut obj)) => {
                if let Value::Object(def_obj) = defaults {
                    for (k, v) in def_obj {
                        obj.entry(k).or_insert(v);
                    }
                }
                Value::Object(obj)
            }
            Ok(other) => {
                let backup = backup_corrupt_file(path);
                eprintln!(
                    "[storage] Expected JSON object in {}, got {:?} (backup: {:?})",
                    path.display(),
                    other,
                    backup
                );
                std::mem::take(&mut defaults)
            }
            Err(err) => {
                let backup = backup_corrupt_file(path);
                eprintln!(
                    "[storage] Failed to read {}, reinitializing (backup: {:?}): {err}",
                    path.display(),
                    backup
                );
                defaults
            }
        }
    }

    fn ensure_obj_mut<'a>(&'a mut self, key: &str) -> &'a mut Map<String, Value> {
        if !self.data.is_object() {
            self.data = default_state();
        }
        let root = self.data.as_object_mut().expect("root is object");
        if !root.get(key).map(|v| v.is_object()).unwrap_or(false) {
            root.insert(key.to_string(), Value::Object(Map::new()));
        }
        root.get_mut(key)
            .and_then(|v| v.as_object_mut())
            .expect("section is object")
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

    pub fn flush_sync_log(&mut self) -> bool {
        match self.flush() {
            Ok(()) => true,
            Err(err) => {
                eprintln!("[storage] Final flush failed for {}: {err}", self.path.display());
                false
            }
        }
    }

    // ---- Latency offsets ----
    pub fn get_latency(&self, track_key: &str) -> Option<i64> {
        self.data
            .get("latency_ms")
            .and_then(|v| v.get(track_key))
            .and_then(|v| v.as_i64())
    }

    pub fn set_latency(&mut self, track_key: &str, offset_ms: i64) {
        let clamped = offset_ms.clamp(-3000, 3000);
        let map = self.ensure_obj_mut("latency_ms");
        if map.contains_key(track_key) {
            map.shift_remove(track_key);
        } else if map.len() >= MAX_LATENCY_ENTRIES {
            if let Some(first_key) = map.keys().next().cloned() {
                map.shift_remove(&first_key);
            }
        }
        map.insert(track_key.to_string(), json!(clamped));
        self.dirty = true;
    }

    // ---- Window geometry ----
    pub fn get_window_size(&self) -> Option<(i32, i32)> {
        let win = self.data.get("window")?.as_object()?;
        let w = win.get("width")?.as_i64()? as i32;
        let h = win.get("height")?.as_i64()? as i32;
        if w > 0 && h > 0 {
            Some((w, h))
        } else {
            None
        }
    }

    pub fn save_window_size(&mut self, width: i32, height: i32) {
        let win = self.ensure_obj_mut("window");
        win.insert("width".to_string(), json!(width));
        win.insert("height".to_string(), json!(height));
        self.dirty = true;
    }

    pub fn get_mini_size(&self) -> (i32, i32) {
        let mini = self.data.get("window").and_then(|w| w.get("mini"));
        let w = mini.and_then(|m| m.get("width")).and_then(|v| v.as_i64()).unwrap_or(420) as i32;
        let h = mini.and_then(|m| m.get("height")).and_then(|v| v.as_i64()).unwrap_or(130) as i32;
        (w.max(200), h.max(80))
    }

    // ---- TTML Library index & bindings ----
    fn ensure_ttml_mut(&mut self) -> &mut Map<String, Value> {
        let ttml = self.ensure_obj_mut("ttml");
        if !ttml.get("files").map(|v| v.is_object()).unwrap_or(false) {
            ttml.insert("files".to_string(), json!({}));
        }
        if !ttml.get("bindings").map(|v| v.is_object()).unwrap_or(false) {
            ttml.insert("bindings".to_string(), json!({}));
        }
        ttml
    }

    pub fn get_ttml_files(&self) -> Map<String, Value> {
        self.data
            .get("ttml")
            .and_then(|t| t.get("files"))
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default()
    }

    pub fn set_ttml_files(&mut self, files: Map<String, Value>) {
        let ttml = self.ensure_ttml_mut();
        ttml.insert("files".to_string(), Value::Object(files));
        self.dirty = true;
    }

    pub fn get_ttml_bindings(&self) -> Map<String, Value> {
        self.data
            .get("ttml")
            .and_then(|t| t.get("bindings"))
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default()
    }

    pub fn set_ttml_binding(&mut self, key: &str, file: &str, enabled: bool) {
        let ttml = self.ensure_ttml_mut();
        let bindings = ttml
            .get_mut("bindings")
            .and_then(|v| v.as_object_mut())
            .expect("bindings map");
        bindings.insert(key.to_string(), json!({ "file": file, "enabled": enabled }));
        self.dirty = true;
    }

    pub fn drop_ttml_binding(&mut self, key: &str) {
        let ttml = self.ensure_ttml_mut();
        if let Some(bindings) = ttml.get_mut("bindings").and_then(|v| v.as_object_mut()) {
            if bindings.remove(key).is_some() {
                self.dirty = true;
            }
        }
    }

    pub fn prune_ttml_bindings(&mut self, valid_files: &std::collections::HashSet<String>) {
        let mut changed = false;
        let ttml = self.ensure_ttml_mut();
        if let Some(bindings) = ttml.get_mut("bindings").and_then(|v| v.as_object_mut()) {
            let stale: Vec<String> = bindings
                .iter()
                .filter_map(|(k, v)| {
                    let f = v.get("file").and_then(|x| x.as_str()).unwrap_or("");
                    if !f.is_empty() && !valid_files.contains(f) {
                        Some(k.clone())
                    } else {
                        None
                    }
                })
                .collect();
            for k in stale {
                bindings.remove(&k);
                changed = true;
            }
        }
        if changed {
            self.dirty = true;
        }
    }

    // ---- Provider prefs & Spicy key ----
    pub fn get_spicy_api_key(&self) -> String {
        self.data
            .get("settings")
            .and_then(|s| s.get("spicy_api_key"))
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .filter(|s| !s.is_empty())
            .or_else(|| std::env::var("SPICY_API_KEY").ok())
            .unwrap_or_default()
    }

    pub fn set_spicy_api_key(&mut self, key: &str) {
        let settings = self.ensure_obj_mut("settings");
        let trimmed = key.trim();
        if trimmed.is_empty() {
            settings.remove("spicy_api_key");
        } else {
            settings.insert("spicy_api_key".to_string(), json!(trimmed));
        }
        self.dirty = true;
    }

    pub fn get_provider_prefs(&self) -> Value {
        self.data
            .get("settings")
            .and_then(|s| s.get("provider_prefs"))
            .cloned()
            .unwrap_or_else(|| json!({}))
    }

    pub fn set_provider_prefs(&mut self, prefs: Value) {
        let settings = self.ensure_obj_mut("settings");
        settings.insert("provider_prefs".to_string(), prefs);
        self.dirty = true;
    }

    // ---- Profiles ----
    pub fn get_profiles(&self) -> Value {
        self.data
            .get("settings")
            .and_then(|s| s.get("profiles"))
            .filter(|v| v.is_object())
            .cloned()
            .unwrap_or_else(|| json!({}))
    }

    pub fn save_profiles(&mut self, profiles: Value) {
        let settings = self.ensure_obj_mut("settings");
        settings.insert(
            "profiles".to_string(),
            if profiles.is_object() {
                profiles
            } else {
                json!({})
            },
        );
        self.dirty = true;
    }

    // ---- Customization ----
    fn ensure_customization_mut(&mut self) -> &mut Map<String, Value> {
        let cust = self.ensure_obj_mut("customization");
        if !cust.get("state").map(|v| v.is_object()).unwrap_or(false) {
            cust.insert("state".to_string(), json!({}));
        }
        if !cust.get("presets").map(|v| v.is_object()).unwrap_or(false) {
            cust.insert("presets".to_string(), json!({}));
        }
        if !cust
            .get("active_preset_id")
            .map(|v| v.is_string())
            .unwrap_or(false)
        {
            cust.insert("active_preset_id".to_string(), json!("default"));
        }
        cust
    }

    pub fn get_customization_state(&self) -> Value {
        self.data
            .get("customization")
            .and_then(|c| c.get("state"))
            .filter(|v| v.is_object())
            .cloned()
            .unwrap_or_else(|| json!({}))
    }

    pub fn get_customization_active_preset(&self) -> String {
        self.data
            .get("customization")
            .and_then(|c| c.get("active_preset_id"))
            .and_then(|v| v.as_str())
            .unwrap_or("default")
            .to_string()
    }

    pub fn save_customization_state(&mut self, state: Value, active_preset_id: Option<&str>) {
        let cust = self.ensure_customization_mut();
        cust.insert(
            "state".to_string(),
            if state.is_object() { state } else { json!({}) },
        );
        if let Some(pid) = active_preset_id {
            cust.insert("active_preset_id".to_string(), json!(pid));
        }
        self.dirty = true;
    }

    pub fn set_customization_active_preset(&mut self, preset_id: &str) {
        let cust = self.ensure_customization_mut();
        cust.insert("active_preset_id".to_string(), json!(preset_id));
        self.dirty = true;
    }

    pub fn get_custom_presets(&self) -> Map<String, Value> {
        self.data
            .get("customization")
            .and_then(|c| c.get("presets"))
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default()
    }

    pub fn save_custom_preset(&mut self, preset_id: &str, preset_data: Value) {
        let cust = self.ensure_customization_mut();
        let presets = cust
            .get_mut("presets")
            .and_then(|v| v.as_object_mut())
            .expect("presets is object");
        presets.insert(
            preset_id.to_string(),
            if preset_data.is_object() {
                preset_data
            } else {
                json!({})
            },
        );
        self.dirty = true;
    }

    pub fn delete_custom_preset(&mut self, preset_id: &str) -> bool {
        let cust = self.ensure_customization_mut();
        let presets = cust
            .get_mut("presets")
            .and_then(|v| v.as_object_mut())
            .expect("presets is object");
        let removed = presets.remove(preset_id).is_some();
        if removed {
            self.dirty = true;
        }
        removed
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("paprika_storage_{label}_{}_{nanos}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn atomic_write_round_trip_leaves_no_tmp() {
        let dir = temp_dir("roundtrip");
        let path = dir.join("user_state.json");

        let mut store = UserStateStore::load(path.clone());
        store.set_latency("trk-1", 4500);
        store.save_window_size(900, 640);
        store.save_customization_state(json!({ "fontScale": 1.25 }), Some("custom_1"));
        store.flush().unwrap();

        let entries: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(entries, vec!["user_state.json"]);

        let reloaded = UserStateStore::load(path);
        assert_eq!(reloaded.get_latency("trk-1"), Some(3000));
        assert_eq!(reloaded.get_window_size(), Some((900, 640)));
        assert_eq!(reloaded.get_customization_active_preset(), "custom_1");
        assert_eq!(
            reloaded.get_customization_state(),
            json!({ "fontScale": 1.25 })
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_json_backs_up_and_recovers_defaults() {
        let dir = temp_dir("corrupt");
        let path = dir.join("user_state.json");
        fs::write(&path, "{ invalid json !!!").unwrap();

        let store = UserStateStore::load(path.clone());
        assert_eq!(store.get_latency("any"), None);
        assert_eq!(store.get_customization_active_preset(), "default");

        let bak = dir.join("user_state.json.corrupt.bak");
        assert!(bak.exists());
        assert_eq!(fs::read_to_string(&bak).unwrap(), "{ invalid json !!!");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn latency_evicts_oldest_not_alphabetically_first() {
        let dir = temp_dir("latency_lru");
        let mut store = UserStateStore::load(dir.join("user_state.json"));
        store.set_latency("zzz_oldest", 10);
        for i in 0..(MAX_LATENCY_ENTRIES - 1) {
            store.set_latency(&format!("aaa_{i:04}"), i as i64);
        }
        // Touching "zzz_oldest" moves it to the back so "aaa_0000" is now oldest.
        store.set_latency("zzz_oldest", 20);
        store.set_latency("mmm_new", 30);
        assert_eq!(store.get_latency("zzz_oldest"), Some(20));
        assert_eq!(store.get_latency("aaa_0000"), None);
        assert_eq!(store.get_latency("mmm_new"), Some(30));
        let _ = fs::remove_dir_all(&dir);
    }
}
