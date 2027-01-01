//! Shared canonical lyric types and metadata helpers matching `core/parser.py`,
//! `core/ttml.py`, and `core/metadata.py`.

pub mod parser;
pub mod ttml;
pub mod ttml_library;

use regex::Regex;
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Letter {
    pub text: String,
    #[serde(rename = "startTimeMs")]
    pub start_time_ms: f64,
    #[serde(rename = "endTimeMs")]
    pub end_time_ms: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Syllable {
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw: Option<String>,
    #[serde(rename = "startTimeMs")]
    pub start_time_ms: f64,
    #[serde(rename = "endTimeMs")]
    pub end_time_ms: f64,
    #[serde(rename = "isExtended", default)]
    pub is_extended: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub letters: Option<Vec<Letter>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Word {
    pub text: String,
    #[serde(rename = "startTimeMs")]
    pub start_time_ms: f64,
    #[serde(rename = "endTimeMs")]
    pub end_time_ms: f64,
    pub syllables: Vec<Syllable>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct LyricLine {
    #[serde(rename = "startTimeMs")]
    pub start_time_ms: f64,
    #[serde(rename = "endTimeMs")]
    pub end_time_ms: f64,
    pub text: String,
    #[serde(default)]
    pub words: Vec<Word>,
    #[serde(rename = "isBackground", default)]
    pub is_background: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub translation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transliteration: Option<String>,
    #[serde(rename = "isStatic", default, skip_serializing_if = "is_false")]
    pub is_static: bool,
}

fn is_false(b: &bool) -> bool {
    !*b
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TtmlAgent {
    pub id: String,
    #[serde(rename = "type")]
    pub agent_type: String,
    pub name: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct TtmlMeta {
    pub title: String,
    pub artist: String,
    pub album: String,
    pub duration_ms: Option<f64>,
    pub lang: String,
    pub timing: String,
    pub timing_declared: String,
    pub spotify_id: String,
    pub apple_music_id: String,
    pub agents: Vec<TtmlAgent>,
    pub translation_lang: String,
    pub transliteration_lang: String,
    pub error: String,
}

pub fn count_syllables(lines: &[LyricLine]) -> usize {
    lines
        .iter()
        .flat_map(|l| l.words.iter())
        .map(|w| w.syllables.len())
        .sum()
}

pub fn is_backing_vocal_text(text: &str) -> bool {
    let t = text.trim();
    (t.starts_with('(') && t.ends_with(')')) || (t.starts_with('（') && t.ends_with('）'))
}

pub fn extract_clean_metadata(raw_title: &str, raw_artist: &str) -> (String, String, String) {
    static BRACKET_NOISE: OnceLock<Regex> = OnceLock::new();
    static BRACKET_FEAT: OnceLock<Regex> = OnceLock::new();
    static INLINE_FEAT: OnceLock<Regex> = OnceLock::new();
    static TRAILING_NOISE: OnceLock<Regex> = OnceLock::new();
    static TOPIC_RE: OnceLock<Regex> = OnceLock::new();
    static ARTIST_FEAT: OnceLock<Regex> = OnceLock::new();
    static WS_RE: OnceLock<Regex> = OnceLock::new();

    let bracket_noise = BRACKET_NOISE.get_or_init(|| {
        Regex::new(
            r"(?i)[\(\[\{]\s*(?:official\s*(?:music\s*)?video|official\s*audio|visualizer|lyrics?(\s*video)?|music\s*video|audio|mv|hd|4k|remaster(?:ed)?(?:\s*\d{4})?|deluxe|bonus\s*track|explicit|clean)\s*[\)\]\}]"
        ).unwrap()
    });
    let bracket_feat = BRACKET_FEAT.get_or_init(|| {
        Regex::new(r"(?i)[\(\[\{]\s*(?:feat\.|ft\.).*?[\)\]\}]").unwrap()
    });
    let inline_feat = INLINE_FEAT.get_or_init(|| {
        Regex::new(r"(?i)\b(?:feat\.|ft\.)\s+.*").unwrap()
    });
    let trailing_noise = TRAILING_NOISE.get_or_init(|| {
        Regex::new(r"(?i)\b(?:official\s*video|official\s*audio|music\s*video|audio|lyrics)\b\s*$").unwrap()
    });
    let topic_re = TOPIC_RE.get_or_init(|| Regex::new(r"(?i)\s*-\s*topic$").unwrap());
    let artist_feat = ARTIST_FEAT.get_or_init(|| Regex::new(r"(?i)\b(?:feat\.|ft\.).*").unwrap());
    let ws_re = WS_RE.get_or_init(|| Regex::new(r"\s+").unwrap());

    let mut title = raw_title
        .trim()
        .replace('【', "[")
        .replace('】', "]")
        .replace('（', "(")
        .replace('）', ")");
    let mut artist = raw_artist.trim().to_string();

    title = bracket_noise.replace_all(&title, "").into_owned();
    title = bracket_feat.replace_all(&title, "").into_owned();
    title = inline_feat.replace_all(&title, "").into_owned();
    title = trailing_noise.replace_all(&title, "").into_owned();

    artist = topic_re.replace_all(&artist, "").trim().to_string();
    artist = artist_feat.replace_all(&artist, "").trim().to_string();

    if !artist.is_empty() {
        let prefix_pat = format!(r"(?i)^{}\s*[-:|]\s*", regex::escape(&artist));
        if let Ok(re) = Regex::new(&prefix_pat) {
            title = re.replace(&title, "").into_owned();
        }
    }

    if let Some((left, right)) = title.split_once(" - ") {
        if !artist.is_empty() && left.trim().eq_ignore_ascii_case(&artist) {
            title = right.trim().to_string();
        } else if artist.is_empty() {
            artist = left.trim().to_string();
            title = right.trim().to_string();
        }
    }

    let cleaned = ws_re.replace_all(&title, " ");
    let title = cleaned
        .trim_matches(|c: char| c.is_whitespace() || matches!(c, '-' | '_' | '[' | ']' | '(' | ')' | '{' | '}' | ':' | '|'))
        .to_string();

    let primary_artist = if artist.is_empty() {
        String::new()
    } else {
        artist
            .split([',', '/', '&'])
            .next()
            .unwrap_or("")
            .trim()
            .to_string()
    };

    (title, primary_artist, artist)
}

pub fn track_cache_key(
    title: &str,
    artist: &str,
    duration_ms: Option<f64>,
    album: Option<&str>,
) -> String {
    let mut base = format!("{}___{}", title.trim(), artist.trim()).to_lowercase();
    if let Some(a) = album.map(str::trim).filter(|s| !s.is_empty()) {
        base.push_str("___");
        base.push_str(&a.to_lowercase());
    }
    if let Some(d) = duration_ms.filter(|d| d.is_finite() && *d > 0.0) {
        let secs = (d / 1000.0).round() as i64;
        format!("{base}___{secs}s")
    } else {
        base
    }
}

/// RFC 3986 percent-encoding for URL path segments (matching Python `quote(..., safe="")`).
pub fn percent_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push('%');
            out.push(char::from_digit((b >> 4) as u32, 16).unwrap().to_ascii_uppercase());
            out.push(char::from_digit((b & 0x0F) as u32, 16).unwrap().to_ascii_uppercase());
        }
    }
    out
}

/// Strict percent-decoder for URL path segments. Rejects malformed `%` escapes,
/// decoded NUL bytes, and invalid UTF-8 sequences.
pub fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            let b = ((hi << 4) | lo) as u8;
            if b == 0 {
                return None;
            }
            out.push(b);
            i += 3;
        } else if bytes[i] == 0 {
            return None;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn percent_decode_handles_valid_unicode_and_rejects_bad_input() {
        assert_eq!(
            percent_decode("My%20Font%2C%20Bold.ttf").as_deref(),
            Some("My Font, Bold.ttf")
        );
        assert_eq!(
            percent_decode("%E3%81%82.woff2").as_deref(),
            Some("あ.woff2")
        );
        assert!(percent_decode("bad%2").is_none());
        assert!(percent_decode("bad%ZZ").is_none());
        assert!(percent_decode("nul%00byte.ttf").is_none());
    }
}
