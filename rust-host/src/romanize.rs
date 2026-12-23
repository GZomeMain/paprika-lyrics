//! Universal lightweight romanization matching `core/romanize.py`.
//!
//! * Chinese -> `pinyin` (plain toneless syllables)
//! * Korean -> pure-Rust Revised Romanization Hangul decomposition
//! * Japanese kana -> `wana_kana` Hepburn romaji (no 15 MB kanji dictionary)
//! * Cyrillic -> pure-Rust table preserving capitalization
//! * Other non-Latin scripts -> `any_ascii`

use any_ascii::any_ascii;
use pinyin::ToPinyin;
use serde::Serialize;
use wana_kana::ConvertJapanese;

use crate::lyrics::LyricLine;

const HANGUL_INITIALS: &[&str] = &[
    "g", "kk", "n", "d", "tt", "r", "m", "b", "pp", "s", "ss", "", "j", "jj", "ch", "k", "t", "p",
    "h",
];
const HANGUL_MEDIALS: &[&str] = &[
    "a", "ae", "ya", "yae", "eo", "e", "yeo", "ye", "o", "wa", "wae", "oe", "yo", "u", "wo", "we",
    "wi", "yu", "eu", "ui", "i",
];
const HANGUL_FINALS: &[&str] = &[
    "", "k", "k", "k", "n", "n", "n", "t", "l", "k", "m", "p", "l", "l", "p", "l", "m", "p", "p",
    "t", "t", "ng", "t", "t", "k", "t", "p", "t",
];

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct SecondaryPatch {
    pub index: usize,
    pub transliteration: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Script {
    Japanese,
    Korean,
    Chinese,
    Cyrillic,
    OtherNonLatin,
    Latin,
}

fn is_kana(cp: u32) -> bool {
    (0x3040..=0x30FF).contains(&cp)
        || (0x31F0..=0x31FF).contains(&cp)
        || (0xFF66..=0xFF9F).contains(&cp)
}

fn is_hangul(cp: u32) -> bool {
    (0xAC00..=0xD7AF).contains(&cp)
        || (0x1100..=0x11FF).contains(&cp)
        || (0x3130..=0x318F).contains(&cp)
}

fn is_cjk(cp: u32) -> bool {
    (0x4E00..=0x9FFF).contains(&cp) || (0x3400..=0x4DBF).contains(&cp)
}

fn is_cyrillic(cp: u32) -> bool {
    (0x0400..=0x052F).contains(&cp)
}

fn is_other_non_latin(cp: u32) -> bool {
    (0x0370..=0x03FF).contains(&cp)
        || (0x0590..=0x05FF).contains(&cp)
        || (0x0600..=0x06FF).contains(&cp)
        || (0x0750..=0x077F).contains(&cp)
        || (0x0900..=0x0DFF).contains(&cp)
        || (0x0E00..=0x0EFF).contains(&cp)
        || (0x10A0..=0x10FF).contains(&cp)
        || (0x0530..=0x058F).contains(&cp)
}

pub fn detect_script(text: &str) -> Script {
    let (mut kana, mut ko, mut zh, mut cyr, mut other) = (0usize, 0, 0, 0, 0);
    for ch in text.chars() {
        let cp = ch as u32;
        if cp < 0x0370 {
            continue;
        }
        if is_kana(cp) {
            kana += 1;
        } else if is_hangul(cp) {
            ko += 1;
        } else if is_cjk(cp) {
            zh += 1;
        } else if is_cyrillic(cp) {
            cyr += 1;
        } else if is_other_non_latin(cp) {
            other += 1;
        }
    }
    if kana > 0 {
        return Script::Japanese;
    }
    let best = [
        (ko, Script::Korean),
        (zh, Script::Chinese),
        (cyr, Script::Cyrillic),
        (other, Script::OtherNonLatin),
    ]
    .into_iter()
    .max_by_key(|(c, _)| *c)
    .unwrap();
    if best.0 > 0 {
        best.1
    } else {
        Script::Latin
    }
}

pub fn romanize_hangul(text: &str) -> String {
    let mut out = String::with_capacity(text.len() * 2);
    for ch in text.chars() {
        let cp = ch as u32;
        if (0xAC00..=0xD7A3).contains(&cp) {
            let s = (cp - 0xAC00) as usize;
            out.push_str(HANGUL_INITIALS[s / 588]);
            out.push_str(HANGUL_MEDIALS[(s % 588) / 28]);
            out.push_str(HANGUL_FINALS[s % 28]);
        } else {
            out.push(ch);
        }
    }
    out
}

fn map_cyrillic(ch: char) -> Option<&'static str> {
    Some(match ch {
        'а' => "a",
        'б' => "b",
        'в' => "v",
        'г' => "g",
        'д' => "d",
        'е' => "e",
        'ё' => "yo",
        'ж' => "zh",
        'з' => "z",
        'и' => "i",
        'й' => "y",
        'к' => "k",
        'л' => "l",
        'м' => "m",
        'н' => "n",
        'о' => "o",
        'п' => "p",
        'р' => "r",
        'с' => "s",
        'т' => "t",
        'у' => "u",
        'ф' => "f",
        'х' => "kh",
        'ц' => "ts",
        'ч' => "ch",
        'ш' => "sh",
        'щ' => "shch",
        'ъ' | 'ь' => "",
        'ы' => "y",
        'э' => "e",
        'ю' => "yu",
        'я' => "ya",
        'ґ' => "g",
        'є' => "ye",
        'і' => "i",
        'ї' => "yi",
        'ў' => "u",
        'ђ' => "dj",
        'ј' => "j",
        'љ' => "lj",
        'њ' => "nj",
        'ћ' => "c",
        'џ' => "dz",
        _ => return None,
    })
}

pub fn romanize_cyrillic(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        let lower = ch.to_lowercase().next().unwrap_or(ch);
        match map_cyrillic(lower) {
            None => out.push(ch),
            Some(m) if ch != lower && !m.is_empty() => {
                let mut cs = m.chars();
                if let Some(first) = cs.next() {
                    out.extend(first.to_uppercase());
                    out.push_str(cs.as_str());
                }
            }
            Some(m) => out.push_str(m),
        }
    }
    out
}

fn romanize_chinese(text: &str) -> String {
    let mut out = String::new();
    for ch in text.chars() {
        if let Some(py) = ch.to_pinyin() {
            if !out.is_empty() && out.chars().last().map(|c| c.is_alphanumeric()).unwrap_or(false) {
                out.push(' ');
            }
            out.push_str(py.plain());
        } else {
            out.push(ch);
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn romanize_japanese_lightweight(text: &str) -> String {
    let rom = text.to_romaji();
    if rom.chars().any(|c| is_cjk(c as u32)) {
        any_ascii(&rom)
    } else {
        rom
    }
}

pub fn romanize_text(text: &str) -> String {
    let cleaned = text.trim();
    if cleaned.is_empty() {
        return String::new();
    }
    let script = detect_script(cleaned);
    if script == Script::Latin {
        return String::new();
    }
    let raw = match script {
        Script::Japanese => romanize_japanese_lightweight(cleaned),
        Script::Korean => romanize_hangul(cleaned),
        Script::Chinese => romanize_chinese(cleaned),
        Script::Cyrillic => romanize_cyrillic(cleaned),
        Script::OtherNonLatin => any_ascii(cleaned),
        Script::Latin => return String::new(),
    };
    let norm = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if norm.is_empty() || norm == cleaned {
        String::new()
    } else {
        norm
    }
}

pub fn needs_romanization(lines: &[LyricLine], source: &str) -> bool {
    if lines.is_empty() || source.to_ascii_lowercase().contains("local") {
        return false;
    }
    lines.iter().any(|l| {
        !l.is_background
            && !l.text.trim().is_empty()
            && detect_script(&l.text) != Script::Latin
            && l.transliteration
                .as_deref()
                .map(|s| s.trim().is_empty())
                .unwrap_or(true)
    })
}

pub fn build_secondary_patches(lines: &[LyricLine], source: &str) -> Vec<SecondaryPatch> {
    if !needs_romanization(lines, source) {
        return Vec::new();
    }
    let mut patches = Vec::new();
    for (idx, line) in lines.iter().enumerate() {
        if line.is_background
            || line
                .transliteration
                .as_deref()
                .map(|s| !s.trim().is_empty())
                .unwrap_or(false)
        {
            continue;
        }
        let rom = romanize_text(&line.text);
        if !rom.is_empty() {
            patches.push(SecondaryPatch {
                index: idx,
                transliteration: rom,
            });
        }
    }
    patches
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn romanizes_zh_ko_ja_cyrillic_and_skips_latin() {
        assert_eq!(romanize_text("Hello world"), "");
        assert_eq!(romanize_text("你好"), "ni hao");
        assert_eq!(romanize_text("안녕"), "annyeong");
        assert_eq!(romanize_text("こんにちは"), "konnichiha");
        assert_eq!(romanize_text("Привет"), "Privet");
        assert!(!romanize_text("مرحبا").is_empty());
    }

    #[test]
    fn needs_romanization_skips_local_ttml() {
        let lines = vec![LyricLine {
            start_time_ms: 0.0,
            end_time_ms: 1000.0,
            text: "こんにちは".to_string(),
            words: vec![],
            is_background: false,
            translation: None,
            transliteration: None,
            is_static: false,
        }];
        assert!(needs_romanization(&lines, "Unison"));
        assert!(!needs_romanization(&lines, "Local TTML (song.ttml)"));
        let patches = build_secondary_patches(&lines, "Unison");
        assert_eq!(patches.len(), 1);
        assert_eq!(patches[0].index, 0);
    }
}
