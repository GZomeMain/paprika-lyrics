//! Local custom font library matching `core/font_library.py` IPC shapes.
//! Fonts are served over the existing `https://paprika.localhost/fonts/<file>`
//! custom protocol instead of giant base64 strings.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::{json, Value};

use crate::lyrics::percent_encode;

const FONT_SUFFIXES: &[&str] = &["ttf", "otf", "woff", "woff2"];
const TRASH_DIR_NAME: &str = ".trash";

static SYSTEM_FONTS_CACHE: OnceLock<Vec<String>> = OnceLock::new();

#[derive(Debug, Clone, Serialize)]
pub struct FontEntry {
    pub id: String,
    pub file: String,
    pub name: String,
    pub label: String,
    pub family: String,
    pub subfamily: String,
    pub weight: u16,
    pub style: String,
    pub size: u64,
    pub url: String,
}

fn clean_system_font_family(raw_name: &str) -> Option<String> {
    let mut s = raw_name.trim();
    // Strip trailing "(TrueType)", "(OpenType)", "(All res)", etc.
    if let Some(idx) = s.rfind('(') {
        if s.ends_with(')') {
            s = s[..idx].trim();
        }
    }
    if s.is_empty() || s.starts_with('@') {
        return None;
    }
    // Strip multi-face "& ..." suffix if present (keep primary family name).
    if let Some(amp) = s.find(" & ") {
        s = s[..amp].trim();
    }
    // Strip common style suffixes so "Arial Bold Italic" collapses to "Arial".
    const SUFFIXES: &[&str] = &[
        " Bold Italic",
        " Bold Oblique",
        " SemiBold Italic",
        " Semibold Italic",
        " Semi Bold Italic",
        " ExtraBold Italic",
        " Extra Bold Italic",
        " UltraBold Italic",
        " Light Italic",
        " ExtraLight Italic",
        " Thin Italic",
        " Medium Italic",
        " Black Italic",
        " Heavy Italic",
        " Condensed Italic",
        " Narrow Italic",
        " Regular",
        " Italic",
        " Oblique",
        " Bold",
        " SemiBold",
        " Semibold",
        " Semi Bold",
        " DemiBold",
        " ExtraBold",
        " Extra Bold",
        " UltraBold",
        " Medium",
        " Light",
        " ExtraLight",
        " Extra Light",
        " Thin",
        " Hairline",
        " Black",
        " Heavy",
        " Book",
    ];
    let mut changed = true;
    while changed {
        changed = false;
        for suf in SUFFIXES {
            if s.len() > suf.len() {
                let split_at = s.len() - suf.len();
                if s.is_char_boundary(split_at) && s[split_at..].eq_ignore_ascii_case(suf) {
                    s = s[..split_at].trim();
                    changed = true;
                    break;
                }
            }
        }
    }
    let cleaned: String = s
        .chars()
        .filter(|c| !c.is_control() && !matches!(*c, '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
        .collect();
    let cleaned = cleaned.trim();
    if cleaned.len() < 2 {
        return None;
    }
    Some(cleaned.to_string())
}

fn query_reg_fonts(key: &str, out: &mut BTreeMap<String, String>) {
    let mut cmd = Command::new("reg");
    cmd.args(["query", key]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let Ok(output) = cmd.output() else {
        return;
    };
    let text = String::from_utf8_lossy(&output.stdout);
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || !trimmed.contains("REG_SZ") {
            continue;
        }
        let Some((name_part, _)) = trimmed.split_once("REG_SZ") else {
            continue;
        };
        if let Some(family) = clean_system_font_family(name_part) {
            out.entry(family.to_lowercase()).or_insert(family);
        }
    }
}

pub fn list_system_fonts() -> &'static [String] {
    SYSTEM_FONTS_CACHE.get_or_init(|| {
        let mut map = BTreeMap::new();
        query_reg_fonts(
            r"HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts",
            &mut map,
        );
        query_reg_fonts(
            r"HKCU\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts",
            &mut map,
        );
        map.into_values().collect()
    })
}

pub fn system_fonts_snapshot() -> Value {
    let fonts = list_system_fonts();
    json!({
        "count": fonts.len(),
        "fonts": fonts,
    })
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
            let stem = p
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or(&name)
                .replace(['_', '-'], " ");
            let lower = stem.to_lowercase();
            let style = if lower.contains("italic") || lower.contains("oblique") {
                "italic".to_string()
            } else {
                "normal".to_string()
            };
            let weight = if lower.contains("black") || lower.contains("heavy") {
                900
            } else if lower.contains("extrabold") || lower.contains("extra bold") {
                800
            } else if lower.contains("semibold") || lower.contains("semi bold") {
                600
            } else if lower.contains("bold") {
                700
            } else if lower.contains("medium") {
                500
            } else if lower.contains("light") {
                300
            } else if lower.contains("thin") {
                200
            } else {
                400
            };
            let safe_id = format!(
                "custom-{}",
                name.chars()
                    .map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '-' })
                    .collect::<String>()
            );
            out.push(FontEntry {
                id: safe_id,
                url: format!("https://paprika.localhost/fonts/{}", percent_encode(&name)),
                file: name.clone(),
                label: stem.clone(),
                family: stem,
                subfamily: String::new(),
                weight,
                style,
                name,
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

    pub fn import_via_dialog(&self) -> Value {
        let _ = fs::create_dir_all(&self.dir);
        let script = r#"
Add-Type -AssemblyName System.Windows.Forms
$dlg = New-Object System.Windows.Forms.OpenFileDialog
$dlg.Title = 'Import Fonts for Paprika Lyrics'
$dlg.Filter = 'Font files (*.ttf;*.otf;*.woff;*.woff2)|*.ttf;*.otf;*.woff;*.woff2'
$dlg.Multiselect = $true
if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
    $dlg.FileNames | ForEach-Object { Write-Output $_ }
}
"#;
        let mut cmd = Command::new("powershell");
        cmd.args(["-NoProfile", "-STA", "-Command", script]);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        let Ok(out) = cmd.output() else {
            return self.snapshot("Could not open file picker");
        };
        let stdout = String::from_utf8_lossy(&out.stdout);
        let mut copied = 0usize;
        for line in stdout.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let src = Path::new(trimmed);
            let Some(fname) = src.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            let ext = src
                .extension()
                .and_then(|e| e.to_str())
                .map(|s| s.to_ascii_lowercase())
                .unwrap_or_default();
            if !FONT_SUFFIXES.contains(&ext.as_str()) {
                continue;
            }
            let dest = self.dir.join(fname);
            if fs::copy(src, &dest).is_ok() {
                copied += 1;
            }
        }
        if copied == 0 {
            self.snapshot("No fonts imported")
        } else if copied == 1 {
            self.snapshot("Imported 1 font")
        } else {
            self.snapshot(&format!("Imported {copied} fonts"))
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
