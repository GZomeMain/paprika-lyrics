//! Canonical media source realization & detection matching `core/source_detector.py`.
//!
//! Classifies Windows SystemMediaTransportControls (GSMTC) AppUserModelIDs and
//! process names into normalized `SourceInfo` metadata for `window.setTransportState`
//! and `ProfileManager` in the frontend.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SourceInfo {
    pub id: String,
    pub group: String,
    pub name: String,
    pub icon: String,
    pub default_latency_ms: i64,
    pub is_browser: bool,
    pub raw_app_id: String,
}

fn is_youtube_media(title: &str, artist: &str) -> bool {
    title.to_ascii_lowercase().contains("youtube")
        || artist.to_ascii_lowercase().contains("youtube")
}

fn browser_source(slug: &str, display: &str, raw_app_id: &str, title: &str, artist: &str) -> SourceInfo {
    if is_youtube_media(title, artist) {
        SourceInfo {
            id: format!("youtube_{slug}"),
            group: "browser".to_string(),
            name: format!("YouTube ({display})"),
            icon: "youtube".to_string(),
            default_latency_ms: 180,
            is_browser: true,
            raw_app_id: raw_app_id.to_string(),
        }
    } else {
        SourceInfo {
            id: format!("browser_{slug}"),
            group: "browser".to_string(),
            name: format!("{display} Media"),
            icon: "browser".to_string(),
            default_latency_ms: 180,
            is_browser: true,
            raw_app_id: raw_app_id.to_string(),
        }
    }
}

fn capitalize_first(s: &str) -> String {
    let mut chars = s.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
        None => String::new(),
    }
}

fn clean_generic_name(app: &str) -> String {
    if app.is_empty() {
        return "Media Player".to_string();
    }
    let tail = app
        .rsplit(['\\', '/', '!'])
        .next()
        .unwrap_or(app);
    let low = tail.to_ascii_lowercase();
    let stripped = if low.ends_with(".exe") || low.ends_with(".app") {
        &tail[..tail.len() - 4]
    } else {
        tail
    };
    if stripped.is_empty() {
        "Media Player".to_string()
    } else {
        capitalize_first(stripped)
    }
}

/// Classifies an SMTC AppUserModelID into a normalized `SourceInfo` descriptor.
pub fn detect_source(raw_app_id: &str, title: &str, artist: &str) -> SourceInfo {
    let app = raw_app_id.trim();
    let low = app.to_ascii_lowercase();

    // 1. Spotify (Desktop Win32 or Store)
    if low.contains("spotify") {
        return SourceInfo {
            id: "spotify".to_string(),
            group: "spotify".to_string(),
            name: "Spotify".to_string(),
            icon: "spotify".to_string(),
            default_latency_ms: 0,
            is_browser: false,
            raw_app_id: app.to_string(),
        };
    }

    // 2. SimpMusic (YouTube Music Client)
    if low.contains("simpmusic") || low.contains("brahmkshatriya") {
        return SourceInfo {
            id: "simpmusic".to_string(),
            group: "simpmusic".to_string(),
            name: "SimpMusic".to_string(),
            icon: "simpmusic".to_string(),
            default_latency_ms: 120,
            is_browser: false,
            raw_app_id: app.to_string(),
        };
    }

    // 3. Apple Music
    if low.contains("applemusic") || low.contains("appleinc.applemusic") {
        return SourceInfo {
            id: "apple_music".to_string(),
            group: "apple_music".to_string(),
            name: "Apple Music".to_string(),
            icon: "apple".to_string(),
            default_latency_ms: 50,
            is_browser: false,
            raw_app_id: app.to_string(),
        };
    }

    // 4. VLC Media Player
    if low.contains("vlc") {
        return SourceInfo {
            id: "vlc".to_string(),
            group: "vlc".to_string(),
            name: "VLC Media Player".to_string(),
            icon: "vlc".to_string(),
            default_latency_ms: 0,
            is_browser: false,
            raw_app_id: app.to_string(),
        };
    }

    // 5. Foobar2000
    if low.contains("foobar") {
        return SourceInfo {
            id: "foobar2000".to_string(),
            group: "local".to_string(),
            name: "Foobar2000".to_string(),
            icon: "music".to_string(),
            default_latency_ms: 0,
            is_browser: false,
            raw_app_id: app.to_string(),
        };
    }

    // 6. TIDAL
    if low.contains("tidal") {
        return SourceInfo {
            id: "tidal".to_string(),
            group: "streaming".to_string(),
            name: "TIDAL".to_string(),
            icon: "music".to_string(),
            default_latency_ms: 0,
            is_browser: false,
            raw_app_id: app.to_string(),
        };
    }

    // 7. Web Browsers (including Zen Browser & Firefox-family AUMIDs)
    // Note: Windows reports Zen Browser's GSMTC AUMID as `F0DC299D809B9700` (or `zen.exe`).
    if low.contains("f0dc299d809b9700") || low.contains("zen.exe") || low == "zen" || low.contains("zen-browser") {
        return browser_source("zen", "Zen Browser", app, title, artist);
    }
    if low.contains("chrome") {
        return browser_source("chrome", "Chrome", app, title, artist);
    }
    if low.contains("msedge") || low.contains("microsoft.edge") {
        return browser_source("edge", "Edge", app, title, artist);
    }
    if low.contains("firefox") || low.contains("mozilla.firefox") {
        return browser_source("firefox", "Firefox", app, title, artist);
    }
    if low.contains("brave") {
        return browser_source("brave", "Brave", app, title, artist);
    }
    if low.contains("opera") {
        return browser_source("opera", "Opera", app, title, artist);
    }
    if low.contains("vivaldi") {
        return browser_source("vivaldi", "Vivaldi", app, title, artist);
    }

    // 8. Windows Media Player / Groove
    if low.contains("zunemusic") || low.contains("windows.media") || low.contains("wmplayer") {
        return SourceInfo {
            id: "windows_media".to_string(),
            group: "local".to_string(),
            name: "Windows Media Player".to_string(),
            icon: "music".to_string(),
            default_latency_ms: 0,
            is_browser: false,
            raw_app_id: app.to_string(),
        };
    }

    // 9. Generic fallback
    SourceInfo {
        id: "generic".to_string(),
        group: "generic".to_string(),
        name: clean_generic_name(app),
        icon: "generic".to_string(),
        default_latency_ms: 0,
        is_browser: false,
        raw_app_id: app.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_desktop_players() {
        let sp = detect_source("Spotify.exe", "Song", "Artist");
        assert_eq!(sp.id, "spotify");
        assert_eq!(sp.name, "Spotify");
        assert!(!sp.is_browser);

        let simp = detect_source("com.maxrave.simpmusic", "Song", "Artist");
        assert_eq!(simp.id, "simpmusic");
        assert_eq!(simp.default_latency_ms, 120);

        let simp2 = detect_source("Brahmkshatriya.SimpMusic", "Song", "Artist");
        assert_eq!(simp2.id, "simpmusic");

        let apple = detect_source("AppleInc.AppleMusicWin_nzyj5cx40ttqa!App", "", "");
        assert_eq!(apple.id, "apple_music");
        assert_eq!(apple.icon, "apple");

        let tidal = detect_source("TIDAL.exe", "", "");
        assert_eq!(tidal.id, "tidal");
        assert_eq!(tidal.name, "TIDAL");

        let vlc = detect_source("vlc.exe", "", "");
        assert_eq!(vlc.id, "vlc");

        let wmp = detect_source("Microsoft.ZuneMusic_8wekyb3d8bbwe!Microsoft.ZuneMusic", "", "");
        assert_eq!(wmp.id, "windows_media");
    }

    #[test]
    fn detects_browsers_including_zen_and_youtube_heuristic() {
        let chrome = detect_source("chrome.exe", "Track Name", "Artist");
        assert_eq!(chrome.id, "browser_chrome");
        assert_eq!(chrome.name, "Chrome Media");
        assert!(chrome.is_browser);
        assert_eq!(chrome.default_latency_ms, 180);

        let chrome_yt = detect_source("chrome.exe", "Track - YouTube", "Channel");
        assert_eq!(chrome_yt.id, "youtube_chrome");
        assert_eq!(chrome_yt.name, "YouTube (Chrome)");
        assert_eq!(chrome_yt.icon, "youtube");

        let edge = detect_source("msedge.exe", "Song", "YouTube Music");
        assert_eq!(edge.id, "youtube_edge");
        assert_eq!(edge.name, "YouTube (Edge)");

        let ff = detect_source("firefox.exe", "Song", "Artist");
        assert_eq!(ff.id, "browser_firefox");
        assert!(ff.is_browser);

        let zen_aumid = detect_source("F0DC299D809B9700", "Song", "Artist");
        assert_eq!(zen_aumid.id, "browser_zen");
        assert_eq!(zen_aumid.name, "Zen Browser Media");
        assert!(zen_aumid.is_browser);

        let zen_yt = detect_source("F0DC299D809B9700", "Song", "YouTube Music");
        assert_eq!(zen_yt.id, "youtube_zen");
        assert_eq!(zen_yt.name, "YouTube (Zen Browser)");
        assert_eq!(zen_yt.icon, "youtube");
    }

    #[test]
    fn detects_generic_fallback_with_clean_name() {
        let empty = detect_source("", "", "");
        assert_eq!(empty.id, "generic");
        assert_eq!(empty.name, "Media Player");

        let custom = detect_source(r"C:\Apps\myplayer.exe", "", "");
        assert_eq!(custom.id, "generic");
        assert_eq!(custom.name, "Myplayer");
        assert!(!custom.is_browser);

        let uwp = detect_source("SomeVendor.App!coolmusic", "", "");
        assert_eq!(uwp.id, "generic");
        assert_eq!(uwp.name, "Coolmusic");
    }
}
