//! Local `.ttml` / `.xml` library matching `core/ttml_library.py`.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use unicode_normalization::char::is_combining_mark;
use unicode_normalization::UnicodeNormalization;

use crate::lyrics::ttml::parse_ttml;
use crate::lyrics::{count_syllables, extract_clean_metadata, track_cache_key, LyricLine};
use crate::storage::UserStateStore;

const MAX_TTML_BYTES: u64 = 10 * 1024 * 1024;
const TRASH_DIR_NAME: &str = ".trash";

pub type TtmlScanResult = (
    HashMap<String, TtmlEntry>,
    HashSet<String>,
    Option<serde_json::Map<String, Value>>,
);

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TtmlEntry {
    pub file: String,
    pub name: String,
    pub size: u64,
    pub mtime: f64,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub duration_ms: Option<f64>,
    pub timing: String,
    pub lang: String,
    pub spotify_id: String,
    pub apple_music_id: String,
    pub title_source: String,
    pub line_count: usize,
    pub syllables: usize,
    pub error: String,
    #[serde(default)]
    pub state: String,
}

#[derive(Debug, Clone)]
pub struct LocalMatch {
    pub kind: String,
    pub file: String,
    pub name: String,
    pub lines: Vec<LyricLine>,
}

fn norm(text: &str) -> String {
    let stripped: String = text
        .nfkd()
        .filter(|c| !is_combining_mark(*c))
        .collect::<String>()
        .replace('&', " and ")
        .to_lowercase();
    let cleaned: String = stripped
        .chars()
        .map(|c| if c.is_alphanumeric() { c } else { ' ' })
        .collect();
    cleaned.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn filename_title(stem: &str) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(
            r"(?i)[\(\[]\s*(?:official\s*(?:music\s*)?video|official\s*audio|lyrics?|ttml|apple\s*music|remaster(?:ed)?(?:\s*\d{4})?|explicit|clean)\s*[\)\]]",
        )
        .unwrap()
    });
    let s = re.replace_all(stem, " ").replace('_', " ");
    s.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .trim_matches(|c: char| matches!(c, ' ' | '-' | '_' | '.'))
        .to_string()
}

fn artist_parts(text: &str) -> HashSet<String> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"(?i)[,/&]|\band\b|\sfeat\.?\s|\sft\.?\s").unwrap());
    re.split(text)
        .map(norm)
        .filter(|s| !s.is_empty())
        .collect()
}

fn artist_matches(entry_artist: &str, want_artist: &str) -> bool {
    if entry_artist.is_empty() || want_artist.is_empty() {
        return false;
    }
    if norm(entry_artist) == norm(want_artist) {
        return true;
    }
    !artist_parts(entry_artist).is_disjoint(&artist_parts(want_artist))
}

pub fn binding_keys(title: &str, artist: &str, album: Option<&str>, duration_ms: Option<f64>) -> Vec<String> {
    let (c_title, p_artist, _) = extract_clean_metadata(title, artist);
    if c_title.is_empty() {
        return Vec::new();
    }
    let mut keys = Vec::new();
    for alb in [album, None] {
        for dur in [duration_ms, None] {
            let k = track_cache_key(&c_title, &p_artist, dur, alb);
            if !k.is_empty() && !keys.contains(&k) {
                keys.push(k);
            }
        }
    }
    keys
}

fn mtime_secs(path: &Path) -> (u64, f64) {
    let Ok(meta) = fs::metadata(path) else {
        return (0, 0.0);
    };
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0);
    (meta.len(), mtime)
}

pub struct TtmlLibrary {
    dir: PathBuf,
    memo: HashMap<String, (f64, u64, Vec<LyricLine>)>,
}

impl TtmlLibrary {
    pub fn new(dir: PathBuf) -> Self {
        Self {
            dir,
            memo: HashMap::new(),
        }
    }

    fn collect_files(&self) -> Vec<PathBuf> {
        let mut out = Vec::new();
        if !self.dir.is_dir() {
            return out;
        }
        fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
            let Ok(rd) = fs::read_dir(dir) else {
                return;
            };
            for ent in rd.flatten() {
                let p = ent.path();
                let name = ent.file_name().to_string_lossy().to_string();
                if name.starts_with('.') {
                    continue;
                }
                if p.is_dir() {
                    walk(&p, out);
                } else if p
                    .extension()
                    .and_then(|e| e.to_str())
                    .map(|e| matches!(e.to_ascii_lowercase().as_str(), "ttml" | "xml"))
                    .unwrap_or(false)
                {
                    out.push(p);
                }
            }
        }
        walk(&self.dir, &mut out);
        out.sort_by(|a, b| a.file_name().cmp(&b.file_name()));
        out
    }

    fn rel_path(&self, path: &Path) -> String {
        path.strip_prefix(&self.dir)
            .unwrap_or(path)
            .to_string_lossy()
            .replace('\\', "/")
    }

    fn parse_file(&self, path: &Path) -> (Vec<LyricLine>, crate::lyrics::TtmlMeta) {
        let (size, _) = mtime_secs(path);
        if size > MAX_TTML_BYTES {
            let m = crate::lyrics::TtmlMeta {
                error: "file too large (max 10MB)".to_string(),
                ..Default::default()
            };
            return (Vec::new(), m);
        }
        match fs::read_to_string(path) {
            Ok(txt) => parse_ttml(&txt, false),
            Err(err) => {
                let m = crate::lyrics::TtmlMeta {
                    error: format!("could not read file ({err})"),
                    ..Default::default()
                };
                (Vec::new(), m)
            }
        }
    }

    pub fn scan(&mut self, store: &mut UserStateStore, force: bool) -> HashMap<String, TtmlEntry> {
        let files_snap = store.get_ttml_files();
        let (index, seen, updated_files) = self.scan_from_snapshot(&files_snap, force);
        store.prune_ttml_bindings(&seen);
        if let Some(map) = updated_files {
            store.set_ttml_files(map);
        }
        index
    }

    pub fn scan_from_snapshot(
        &mut self,
        files_snap: &serde_json::Map<String, Value>,
        force: bool,
    ) -> TtmlScanResult {
        let mut index: HashMap<String, TtmlEntry> = files_snap
            .iter()
            .filter_map(|(k, v)| serde_json::from_value::<TtmlEntry>(v.clone()).ok().map(|e| (k.clone(), e)))
            .collect();

        let mut seen = HashSet::new();
        let mut changed = false;

        for path in self.collect_files() {
            let rel = self.rel_path(&path);
            seen.insert(rel.clone());
            let (size, mtime) = mtime_secs(&path);
            if !force {
                if let Some(existing) = index.get(&rel) {
                    if existing.size == size && (existing.mtime - mtime).abs() < 1e-6 {
                        continue;
                    }
                }
            }
            let (lines, meta) = self.parse_file(&path);
            let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("");
            let name = path.file_name().and_then(|s| s.to_str()).unwrap_or(&rel).to_string();
            let (title, title_source) = if !meta.title.trim().is_empty() {
                (meta.title.trim().to_string(), "metadata".to_string())
            } else {
                let fb = filename_title(stem);
                let src = if fb.is_empty() { "none" } else { "filename" };
                (fb, src.to_string())
            };
            index.insert(
                rel.clone(),
                TtmlEntry {
                    file: rel.clone(),
                    name,
                    size,
                    mtime,
                    title,
                    artist: meta.artist.trim().to_string(),
                    album: meta.album.trim().to_string(),
                    duration_ms: meta.duration_ms,
                    timing: meta.timing,
                    lang: meta.lang,
                    spotify_id: meta.spotify_id,
                    apple_music_id: meta.apple_music_id,
                    title_source,
                    line_count: lines.len(),
                    syllables: count_syllables(&lines),
                    error: meta.error,
                    state: String::new(),
                },
            );
            self.memo.remove(&rel);
            changed = true;
        }

        let removed: Vec<String> = index.keys().filter(|k| !seen.contains(*k)).cloned().collect();
        for k in removed {
            index.remove(&k);
            self.memo.remove(&k);
            changed = true;
        }

        let updated_files = if changed {
            Some(
                index
                    .iter()
                    .filter_map(|(k, v)| serde_json::to_value(v).ok().map(|jv| (k.clone(), jv)))
                    .collect(),
            )
        } else {
            None
        };
        (index, seen, updated_files)
    }

    fn load_lines(&mut self, rel: &str) -> Vec<LyricLine> {
        let path = self.dir.join(rel);
        let (size, mtime) = mtime_secs(&path);
        if let Some((m, s, lines)) = self.memo.get(rel) {
            if (*m - mtime).abs() < 1e-6 && *s == size {
                return lines.clone();
            }
        }
        let (lines, _) = self.parse_file(&path);
        if self.memo.len() >= 8 {
            if let Some(first) = self.memo.keys().next().cloned() {
                self.memo.remove(&first);
            }
        }
        self.memo.insert(rel.to_string(), (mtime, size, lines.clone()));
        lines
    }

    pub fn lookup(
        &mut self,
        store: &mut UserStateStore,
        title: &str,
        artist: &str,
        album: Option<&str>,
        duration_ms: Option<f64>,
    ) -> Option<LocalMatch> {
        let index = self.scan(store, false);
        let bindings = store.get_ttml_bindings();
        self.lookup_in_index(&index, &bindings, title, artist, album, duration_ms)
    }

    /// Read-only lookup against snapshots taken on the UI thread. Returns any
    /// scanned index/valid-file delta so the caller can commit it on the UI
    /// thread without racing on `user_state.json`.
    pub fn lookup_from_snapshot(
        &mut self,
        files_snap: &serde_json::Map<String, Value>,
        bindings_snap: &serde_json::Map<String, Value>,
        title: &str,
        artist: &str,
        album: Option<&str>,
        duration_ms: Option<f64>,
    ) -> (
        Option<LocalMatch>,
        HashSet<String>,
        Option<serde_json::Map<String, Value>>,
    ) {
        let (index, seen, updated_files) = self.scan_from_snapshot(files_snap, false);
        let hit = self.lookup_in_index(&index, bindings_snap, title, artist, album, duration_ms);
        (hit, seen, updated_files)
    }

    fn lookup_in_index(
        &mut self,
        index: &HashMap<String, TtmlEntry>,
        bindings: &serde_json::Map<String, Value>,
        title: &str,
        artist: &str,
        album: Option<&str>,
        duration_ms: Option<f64>,
    ) -> Option<LocalMatch> {
        let keys = binding_keys(title, artist, album, duration_ms);
        if keys.is_empty() {
            return None;
        }
        for key in &keys {
            if let Some(val) = bindings.get(key) {
                let enabled = val.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true);
                let file = val.get("file").and_then(|v| v.as_str()).unwrap_or("");
                if !enabled {
                    return Some(LocalMatch {
                        kind: "off".to_string(),
                        file: String::new(),
                        name: String::new(),
                        lines: Vec::new(),
                    });
                }
                if let Some(entry) = index.get(file) {
                    if entry.error.is_empty() {
                        let lines = self.load_lines(file);
                        if !lines.is_empty() {
                            return Some(LocalMatch {
                                kind: "bound".to_string(),
                                file: file.to_string(),
                                name: entry.name.clone(),
                                lines,
                            });
                        }
                    }
                }
            }
        }

        // Conservative auto-match: title AND artist must match unambiguously
        let want_t = norm(title);
        let want_a = norm(artist);
        if want_t.is_empty() || want_a.is_empty() {
            return None;
        }
        let want_alb = album.map(norm).unwrap_or_default();
        let mut candidates: Vec<&TtmlEntry> = index
            .values()
            .filter(|e| {
                e.error.is_empty()
                    && e.title_source == "metadata"
                    && norm(&e.title) == want_t
                    && artist_matches(&e.artist, artist)
            })
            .collect();
        if candidates.len() > 1 && !want_alb.is_empty() {
            let alb_hits: Vec<&TtmlEntry> = candidates
                .iter()
                .copied()
                .filter(|e| norm(&e.album) == want_alb)
                .collect();
            if !alb_hits.is_empty() {
                candidates = alb_hits;
            }
        }
        if candidates.len() > 1 {
            if let Some(d) = duration_ms.filter(|&d| d > 0.0) {
                let close: Vec<&TtmlEntry> = candidates
                    .iter()
                    .copied()
                    .filter(|e| e.duration_ms.map(|ed| (ed - d).abs() <= 7000.0).unwrap_or(false))
                    .collect();
                if !close.is_empty() {
                    candidates = close;
                }
            }
        }
        if candidates.len() != 1 {
            return None;
        }
        let chosen = candidates[0];
        let lines = self.load_lines(&chosen.file);
        if lines.is_empty() {
            return None;
        }
        Some(LocalMatch {
            kind: "match".to_string(),
            file: chosen.file.clone(),
            name: chosen.name.clone(),
            lines,
        })
    }

    pub fn snapshot(
        &mut self,
        store: &mut UserStateStore,
        title: &str,
        artist: &str,
        album: Option<&str>,
        duration_ms: Option<f64>,
    ) -> Value {
        let index = self.scan(store, false);
        let current = if !title.is_empty() {
            self.lookup(store, title, artist, album, duration_ms)
        } else {
            None
        };
        let active_file = current.as_ref().map(|c| c.file.as_str()).unwrap_or("");
        let mut entries: Vec<TtmlEntry> = index.into_values().collect();
        entries.sort_by_key(|a| a.name.to_lowercase());
        for e in &mut entries {
            if !active_file.is_empty() && e.file == active_file {
                e.state = current.as_ref().map(|c| c.kind.clone()).unwrap_or_default();
            } else if e.title_source == "metadata"
                && !title.is_empty()
                && norm(&e.title) == norm(title)
                && artist_matches(&e.artist, artist)
            {
                e.state = "candidate".to_string();
            }
        }
        let cur_json = if title.is_empty() {
            Value::Null
        } else {
            json!({
                "title": title,
                "artist": artist,
                "kind": current.as_ref().map(|c| c.kind.as_str()).unwrap_or(""),
                "file": active_file,
                "name": current.as_ref().map(|c| c.name.as_str()).unwrap_or(""),
                "candidates": []
            })
        };
        json!({
            "dir": self.dir.to_string_lossy(),
            "count": entries.len(),
            "entries": entries,
            "current": cur_json,
            "trash": self.trash_count()
        })
    }

    fn trash_count(&self) -> usize {
        fs::read_dir(self.dir.join(TRASH_DIR_NAME))
            .ok()
            .map(|rd| rd.flatten().filter(|e| e.path().is_file()).count())
            .unwrap_or(0)
    }

    pub fn bind(
        &mut self,
        store: &mut UserStateStore,
        rel: &str,
        title: &str,
        artist: &str,
        album: Option<&str>,
        duration_ms: Option<f64>,
    ) -> Value {
        let index = self.scan(store, false);
        if !rel.is_empty() && !index.contains_key(rel) {
            return json!({ "ok": false, "reason": "unknown file" });
        }
        let keys = binding_keys(title, artist, album, duration_ms);
        let Some(last) = keys.last().cloned() else {
            return json!({ "ok": false, "reason": "no track" });
        };
        for stale in &keys[..keys.len() - 1] {
            store.drop_ttml_binding(stale);
        }
        store.set_ttml_binding(&last, rel, true);
        let _ = store.flush();
        json!({ "ok": true, "key": last, "file": rel })
    }

    pub fn set_enabled(
        &self,
        store: &mut UserStateStore,
        title: &str,
        artist: &str,
        album: Option<&str>,
        duration_ms: Option<f64>,
        enabled: bool,
    ) -> Value {
        let keys = binding_keys(title, artist, album, duration_ms);
        let Some(last) = keys.last().cloned() else {
            return json!({ "ok": false, "reason": "no track" });
        };
        let bindings = store.get_ttml_bindings();
        for key in &keys {
            if let Some(val) = bindings.get(key) {
                let file = val.get("file").and_then(|v| v.as_str()).unwrap_or("");
                if enabled && file.is_empty() {
                    store.drop_ttml_binding(key);
                } else {
                    store.set_ttml_binding(key, file, enabled);
                }
                let _ = store.flush();
                return json!({ "ok": true, "key": key, "enabled": enabled });
            }
        }
        if !enabled {
            store.set_ttml_binding(&last, "", false);
            let _ = store.flush();
        }
        json!({ "ok": true, "key": last, "enabled": enabled })
    }

    pub fn remove_file(&mut self, store: &mut UserStateStore, rel: &str) -> Value {
        let index = self.scan(store, false);
        let Some(entry) = index.get(rel) else {
            return json!({ "ok": false, "reason": "not in the library", "name": rel });
        };
        let src = self.dir.join(rel);
        let trash = self.dir.join(TRASH_DIR_NAME);
        let _ = fs::create_dir_all(&trash);
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let dest = trash.join(format!("{stamp}-{}", entry.name));
        if let Err(err) = fs::rename(&src, &dest) {
            return json!({ "ok": false, "reason": format!("could not remove ({err})"), "name": entry.name });
        }
        self.memo.remove(rel);
        let _ = self.scan(store, false);
        let _ = store.flush();
        json!({ "ok": true, "name": entry.name })
    }

    fn unique_target(&self, name: &str) -> PathBuf {
        let candidate = self.dir.join(name);
        if !candidate.exists() {
            return candidate;
        }
        let stem = candidate
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or(name);
        let ext = candidate
            .extension()
            .and_then(|s| s.to_str())
            .map(|e| format!(".{e}"))
            .unwrap_or_default();
        for i in 2..1000 {
            let alt = self.dir.join(format!("{stem} ({i}){ext}"));
            if !alt.exists() {
                return alt;
            }
        }
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        self.dir.join(format!("{stem}-{stamp}{ext}"))
    }

    pub fn add_files(&mut self, paths: &[PathBuf]) -> Value {
        let _ = fs::create_dir_all(&self.dir);
        let mut added = Vec::new();
        let mut skipped = Vec::new();
        let mut failed = Vec::new();
        let lib_canon = fs::canonicalize(&self.dir).ok();

        for source in paths {
            let fname = source
                .file_name()
                .and_then(|n| n.to_str())
                .map(str::to_string)
                .unwrap_or_else(|| source.to_string_lossy().to_string());
            if !source.is_file() {
                failed.push(json!({ "name": fname, "reason": "not a file" }));
                continue;
            }
            let ext = source
                .extension()
                .and_then(|e| e.to_str())
                .map(|s| s.to_ascii_lowercase())
                .unwrap_or_default();
            if !matches!(ext.as_str(), "ttml" | "xml") {
                failed.push(json!({ "name": fname, "reason": "not a .ttml file" }));
                continue;
            }
            if let (Some(ref lc), Ok(src_canon)) = (&lib_canon, fs::canonicalize(source)) {
                if src_canon.parent() == Some(lc.as_path()) {
                    skipped.push(json!(fname));
                    continue;
                }
            }
            let target = self.unique_target(&fname);
            let target_name = target
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(&fname)
                .to_string();
            if let Err(err) = fs::copy(source, &target) {
                failed.push(json!({ "name": fname, "reason": err.to_string() }));
                continue;
            }
            let (lines, meta) = self.parse_file(&target);
            if !meta.error.is_empty() {
                failed.push(json!({ "name": target_name, "reason": meta.error }));
            } else {
                added.push(json!({ "name": target_name, "lines": lines.len() }));
            }
        }

        json!({ "added": added, "skipped": skipped, "failed": failed })
    }

    pub fn pick_files_via_dialog() -> Vec<PathBuf> {
        let script = r#"
Add-Type -AssemblyName System.Windows.Forms
$dlg = New-Object System.Windows.Forms.OpenFileDialog
$dlg.Title = 'Import TTML Lyrics for Paprika Lyrics'
$dlg.Filter = 'TTML files (*.ttml;*.xml)|*.ttml;*.xml'
$dlg.Multiselect = $true
if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
    $dlg.FileNames | ForEach-Object { Write-Output $_ }
}
"#;
        let mut cmd = Command::new(crate::storage::system_binary_path(
            r"System32\WindowsPowerShell\v1.0\powershell.exe",
        ));
        cmd.args(["-NoProfile", "-STA", "-Command", script]);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        let Ok(out) = cmd.output() else {
            return Vec::new();
        };
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .collect()
    }

    pub fn safe_reveal_target(&self, rel: &str) -> Option<PathBuf> {
        if rel.is_empty() || rel.contains('\0') {
            return None;
        }
        let path = Path::new(rel);
        let mut clean = PathBuf::new();
        for comp in path.components() {
            match comp {
                Component::Normal(seg) => clean.push(seg),
                Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                    return None;
                }
                Component::CurDir => {}
            }
        }
        if clean.as_os_str().is_empty() {
            return None;
        }
        let target = self.dir.join(&clean);
        if !target.is_file() {
            return None;
        }
        let dir_canon = fs::canonicalize(&self.dir).ok()?;
        let target_canon = fs::canonicalize(&target).ok()?;
        if target_canon.starts_with(&dir_canon) {
            Some(target_canon)
        } else {
            None
        }
    }

    pub fn reveal(&self, rel: &str) -> bool {
        let _ = fs::create_dir_all(&self.dir);
        let explorer = crate::storage::system_binary_path("explorer.exe");
        if let Some(canon) = self.safe_reveal_target(rel) {
            return Command::new(&explorer)
                .arg(format!("/select,{}", canon.to_string_lossy()))
                .spawn()
                .is_ok();
        }
        Command::new(&explorer).arg(&self.dir).spawn().is_ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn add_files_copies_skips_and_reports_invalid() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let base = std::env::temp_dir().join(format!("paprika_ttml_lib_{}_{nanos}", std::process::id()));
        let lib_dir = base.join("ttml");
        let src_dir = base.join("src");
        fs::create_dir_all(&lib_dir).unwrap();
        fs::create_dir_all(&src_dir).unwrap();

        let valid_ttml = r#"<tt xmlns="http://www.w3.org/ns/ttml"><body><div><p begin="00:00.00" end="00:02.00">Hello</p></div></body></tt>"#;
        let valid_path = src_dir.join("song.ttml");
        let bad_ext = src_dir.join("notes.txt");
        let in_lib = lib_dir.join("existing.ttml");
        fs::write(&valid_path, valid_ttml).unwrap();
        fs::write(&bad_ext, "nope").unwrap();
        fs::write(&in_lib, valid_ttml).unwrap();

        let mut lib = TtmlLibrary::new(lib_dir.clone());
        let report = lib.add_files(&[valid_path, bad_ext, in_lib]);
        assert_eq!(report["added"].as_array().unwrap().len(), 1);
        assert_eq!(report["skipped"].as_array().unwrap().len(), 1);
        assert_eq!(report["failed"].as_array().unwrap().len(), 1);
        assert!(lib_dir.join("song.ttml").is_file());

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn reveal_target_blocks_absolute_unc_traversal_and_outside_symlinks() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let base = std::env::temp_dir().join(format!("paprika_ttml_rev_{}_{nanos}", std::process::id()));
        let lib_dir = base.join("ttml");
        let outside = base.join("secret.ttml");
        fs::create_dir_all(&lib_dir).unwrap();
        fs::write(lib_dir.join("ok.ttml"), b"<tt/>").unwrap();
        fs::write(&outside, b"<tt/>").unwrap();

        let lib = TtmlLibrary::new(lib_dir.clone());
        assert!(lib.safe_reveal_target("ok.ttml").is_some());
        assert!(lib.safe_reveal_target(r"C:\Windows\System32\calc.exe").is_none());
        assert!(lib.safe_reveal_target(r"\\server\share\file.ttml").is_none());
        assert!(lib.safe_reveal_target(r"..\secret.ttml").is_none());

        #[cfg(windows)]
        {
            let link_path = lib_dir.join("escape.ttml");
            if std::os::windows::fs::symlink_file(&outside, &link_path).is_ok() {
                assert!(lib.safe_reveal_target("escape.ttml").is_none());
            }
        }

        let _ = fs::remove_dir_all(&base);
    }
}
