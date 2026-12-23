//! Local custom font library matching `core/font_library.py` IPC shapes.
//! Fonts are served over the existing `https://paprika.localhost/fonts/<file>`
//! custom protocol instead of giant base64 strings.

use std::fs;
use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::{json, Value};

use crate::lyrics::percent_encode;

const FONT_SUFFIXES: &[&str] = &["ttf", "otf", "woff", "woff2"];
const TRASH_DIR_NAME: &str = ".trash";

#[derive(Debug, Clone, Serialize)]
pub struct FontEntry {
    pub file: String,
    pub name: String,
    pub family: String,
    pub size: u64,
    pub url: String,
}

pub fn mime_for_font(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("ttf") => "font/ttf",
        Some("otf") => "font/otf",
        Some("woff") => "font/woff",
        Some("woff2") => "font/woff2",
        _ => "application/octet-stream",
    }
}

pub fn is_safe_font_rel(rel: &str) -> bool {
    let trimmed = rel.trim_start_matches('/');
    if trimmed.is_empty() {
        return false;
    }
    Path::new(trimmed)
        .components()
        .all(|c| matches!(c, Component::Normal(_) | Component::CurDir))
}

pub struct FontLibrary {
    dir: PathBuf,
}

impl FontLibrary {
    pub fn new(dir: PathBuf) -> Self {
        Self { dir }
    }

    pub fn entries(&self) -> Vec<FontEntry> {
        let mut out = Vec::new();
        if !self.dir.is_dir() {
            return out;
        }
        let Ok(rd) = fs::read_dir(&self.dir) else {
            return out;
        };
        for ent in rd.flatten() {
            let p = ent.path();
            let name = ent.file_name().to_string_lossy().to_string();
            if name.starts_with('.') || !p.is_file() {
                continue;
            }
            let ext = p
                .extension()
                .and_then(|e| e.to_str())
                .map(|s| s.to_ascii_lowercase())
                .unwrap_or_default();
            if !FONT_SUFFIXES.contains(&ext.as_str()) {
                continue;
            }
            let size = fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
            let family = p
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or(&name)
                .replace(['_', '-'], " ");
            out.push(FontEntry {
                url: format!("https://paprika.localhost/fonts/{}", percent_encode(&name)),
                file: name.clone(),
                name,
                family,
                size,
            });
        }
        out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
        out
    }

    pub fn snapshot(&self, status: &str) -> Value {
        let entries = self.entries();
        let trash = fs::read_dir(self.dir.join(TRASH_DIR_NAME))
            .ok()
            .map(|rd| rd.flatten().filter(|e| e.path().is_file()).count())
            .unwrap_or(0);
        json!({
            "dir": self.dir.to_string_lossy(),
            "count": entries.len(),
            "entries": entries,
            "trash": trash,
            "status": status
        })
    }

    pub fn data_url(&self, rel: &str) -> String {
        if !is_safe_font_rel(rel) {
            return String::new();
        }
        let target = self.dir.join(rel);
        if target.is_file() {
            format!("https://paprika.localhost/fonts/{}", percent_encode(rel))
        } else {
            String::new()
        }
    }

    pub fn read_bytes(&self, rel: &str) -> Option<(&'static str, Vec<u8>)> {
        if !is_safe_font_rel(rel) {
            return None;
        }
        let target = self.dir.join(rel);
        let bytes = fs::read(&target).ok()?;
        Some((mime_for_font(&target), bytes))
    }

    pub fn remove_file(&self, rel: &str) -> Value {
        if !is_safe_font_rel(rel) {
            return self.snapshot("invalid font path");
        }
        let src = self.dir.join(rel);
        if !src.is_file() {
            return self.snapshot("font not found");
        }
        let trash = self.dir.join(TRASH_DIR_NAME);
        let _ = fs::create_dir_all(&trash);
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let dest = trash.join(format!("{stamp}-{rel}"));
        match fs::rename(&src, &dest) {
            Ok(()) => self.snapshot(&format!("Removed {rel} (moved to .trash)")),
            Err(e) => self.snapshot(&format!("Could not remove: {e}")),
        }
    }

    pub fn reveal(&self, rel: &str) -> bool {
        let _ = fs::create_dir_all(&self.dir);
        if is_safe_font_rel(rel) {
            let target = self.dir.join(rel);
            if target.is_file() {
                if let Ok(canon) = fs::canonicalize(&target) {
                    return std::process::Command::new("explorer.exe")
                        .arg(format!("/select,{}", canon.to_string_lossy()))
                        .spawn()
                        .is_ok();
                }
            }
        }
        std::process::Command::new("explorer.exe")
            .arg(&self.dir)
            .spawn()
            .is_ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_guards_traversal_and_trashes_font() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("paprika_fonts_{}_{nanos}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("MyFont.woff2"), b"fakefont").unwrap();
        fs::write(dir.join("notes.txt"), b"ignore").unwrap();

        let lib = FontLibrary::new(dir.clone());
        let snap = lib.snapshot("");
        assert_eq!(snap["count"], json!(1));
        assert_eq!(snap["entries"][0]["file"], json!("MyFont.woff2"));
        assert!(lib.read_bytes("../secret.ttf").is_none());
        assert!(lib.data_url("../secret.ttf").is_empty());
        assert!(lib.data_url("MyFont.woff2").starts_with("https://paprika.localhost/fonts/"));

        let after = lib.remove_file("MyFont.woff2");
        assert_eq!(after["count"], json!(0));
        assert_eq!(after["trash"], json!(1));

        let _ = fs::remove_dir_all(&dir);
    }
}
