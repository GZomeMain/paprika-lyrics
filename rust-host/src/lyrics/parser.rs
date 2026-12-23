//! Lyric parsers matching `core/parser.py`, `core/providers/yrc.py`, and
//! `core/providers/qrc.py`.
//!
//! Verified against `../tests/fixtures/parity/parser_cases.json`.

use std::sync::OnceLock;

use regex::Regex;
use serde_json::Value;

use crate::lyrics::{is_backing_vocal_text, Letter, LyricLine, Syllable, Word};

const MAX_WORD_END_BORROW_MS: f64 = 700.0;
const MAX_LINE_TAIL_MS: f64 = 8000.0;
const LINE_TAIL_FACTOR: f64 = 1.6;
const EXTENDED_SYL_MS: f64 = 550.0;

const COMMON_CONTRACTIONS: &[&str] = &[
    "'re", "'ve", "'ll", "'d", "'m", "'s", "n't", "d've", "'cause", "'em", "'bout", "'til",
    "’re", "’ve", "’ll", "’d", "’m", "’s", "n’t", "’cause", "’em",
];

const COMMON_SPLIT_WORDS: &[&str] = &[
    "special", "weirdo", "surprised", "woman", "women", "beautiful", "feather", "living",
    "loving", "sliding", "gravity", "broken", "calling", "crawling", "waiting", "hoping",
    "fading", "healing", "shining", "burning", "running", "whisper", "shadow", "silence",
    "trouble", "secret", "future", "reason", "listen", "remember", "forget", "forgive",
    "forever", "never", "always", "almost", "together", "tonight", "believing", "deliver",
    "surrender", "everybody", "somebody", "nobody", "something", "anything", "nothing",
    "someone", "anyone", "everyone", "somewhere", "anywhere", "nowhere",
];

const FUNCTION_WORDS: &[&str] = &[
    "a", "an", "the", "of", "to", "in", "on", "at", "it", "is", "as", "and", "or", "but", "so",
    "my", "me", "i", "you", "your",
];

#[derive(Debug, Clone)]
pub struct RawSyllable {
    pub raw_text: String,
    pub start_time_ms: f64,
    pub end_time_ms: f64,
    pub letters: Option<Vec<Letter>>,
    pub is_part_of_word: Option<bool>,
}

pub fn clean_syllable_text(txt: &str) -> String {
    txt.trim().trim_end_matches('-').to_string()
}

fn is_stray_trailing_cap(word: &str) -> bool {
    let mut chars = word.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_alphabetic() {
        return false;
    }
    let rest: Vec<char> = chars.collect();
    if rest.len() < 2 {
        return false;
    }
    rest[..rest.len() - 1].iter().all(|c| c.is_ascii_lowercase())
        && rest.last().map(|c| c.is_ascii_uppercase()).unwrap_or(false)
}

pub fn build_word(mut sylls: Vec<Syllable>) -> Word {
    let len = sylls.len();
    let mut parts = Vec::with_capacity(len);
    for (i, syl) in sylls.iter_mut().enumerate() {
        let mut t = syl.text.clone();
        let raw_trimmed = syl.raw.as_deref().unwrap_or("").trim_end();
        if i + 1 < len && raw_trimmed.ends_with('-') && !t.ends_with('-') {
            t.push('-');
            syl.text = t.clone();
        }
        parts.push(t);
    }
    let mut word_text = parts.concat();
    if is_stray_trailing_cap(&word_text) {
        if let Some(last) = word_text.pop() {
            word_text.push(last.to_ascii_lowercase());
        }
        for syl in sylls.iter_mut().rev() {
            if let Some(last) = syl.text.pop() {
                syl.text.push(last.to_ascii_lowercase());
                break;
            }
        }
    }
    let start = sylls.first().map(|s| s.start_time_ms).unwrap_or(0.0);
    let end = sylls.last().map(|s| s.end_time_ms).unwrap_or(start);
    Word {
        text: word_text,
        start_time_ms: start,
        end_time_ms: end,
        syllables: sylls,
    }
}

pub fn fallback_segment_syllables(syllables: &[RawSyllable]) -> Vec<Word> {
    if syllables.is_empty() {
        return Vec::new();
    }
    let mut words = Vec::new();
    let mut curr_group: Vec<Syllable> = Vec::new();

    for (i, s) in syllables.iter().enumerate() {
        let raw = s.raw_text.as_str();
        let txt = clean_syllable_text(raw);
        let s_obj = Syllable {
            text: txt.clone(),
            raw: Some(raw.to_string()),
            start_time_ms: s.start_time_ms,
            end_time_ms: s.end_time_ms,
            is_extended: (s.end_time_ms - s.start_time_ms) >= EXTENDED_SYL_MS,
            letters: s.letters.clone(),
        };
        curr_group.push(s_obj);

        let is_boundary = if raw.ends_with(' ') || raw.ends_with('\t') || i + 1 == syllables.len() {
            true
        } else if let Some(part) = s.is_part_of_word {
            !part
        } else {
            let next_s = &syllables[i + 1];
            let next_raw = next_s.raw_text.trim().to_lowercase();
            let accum: String = curr_group.iter().map(|it| it.text.to_lowercase()).collect();
            let combined = format!("{accum}{next_raw}");

            if raw.ends_with('-')
                || COMMON_CONTRACTIONS.iter().any(|c| next_raw.starts_with(c))
                || COMMON_SPLIT_WORDS.contains(&combined.as_str())
            {
                false
            } else if (next_s.start_time_ms - s.end_time_ms) > 220.0
                || matches!(txt.chars().last(), Some('.' | ',' | '!' | '?' | ';' | ':'))
            {
                true
            } else {
                true
            }
        };

        if is_boundary {
            words.push(build_word(std::mem::take(&mut curr_group)));
        }
    }

    words
}

fn vowel_groups(txt: &str) -> usize {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)[aeiouy]+").unwrap())
        .find_iter(txt)
        .count()
}

fn strip_to_word_apos(txt: &str) -> String {
    txt.chars()
        .filter(|c| c.is_alphanumeric() || *c == '_' || *c == '\'')
        .collect::<String>()
        .to_lowercase()
}

fn is_stressed_syllable(sylls: &[&Syllable], idx: usize) -> bool {
    let raw = sylls[idx].raw.as_deref().unwrap_or(&sylls[idx].text);
    let txt = clean_syllable_text(raw);
    let low = strip_to_word_apos(&txt);
    if low.is_empty() || FUNCTION_WORDS.contains(&low.as_str()) {
        return false;
    }
    if vowel_groups(&low) >= 2 {
        return true;
    }
    idx > 0 && (raw.ends_with(' ') || raw.ends_with('\t'))
}

fn line_metrics(line: &LyricLine) -> Option<(f64, f64, f64, usize)> {
    let sylls: Vec<&Syllable> = line.words.iter().flat_map(|w| w.syllables.iter()).collect();
    if sylls.len() < 2 {
        return None;
    }
    let span_ms = line.end_time_ms - line.start_time_ms;
    if span_ms <= 0.0 {
        return None;
    }
    let intervals: Vec<f64> = sylls
        .windows(2)
        .map(|w| w[1].start_time_ms - w[0].start_time_ms)
        .filter(|d| (80.0..=2500.0).contains(d))
        .collect();
    if intervals.is_empty() {
        return None;
    }
    let mean_ioi = intervals.iter().sum::<f64>() / intervals.len() as f64;
    let density = sylls.len() as f64 / (span_ms / 1000.0);
    let tempo_score = (1.0 - (mean_ioi.max(1.0) / 400.0).log2().abs()).max(0.0);
    let written = line.text.split_whitespace().count().max(1) as f64;
    let vocal_ratio = (sylls.len() as f64 / written).min(1.0);
    let energy = (0.45 + 0.30 * tempo_score + 0.35 * vocal_ratio).clamp(0.5, 1.15);
    Some((mean_ioi, density, energy, sylls.len()))
}

pub fn enrich_lrclib_word_timings(lines: &mut [LyricLine]) {
    if lines.is_empty() {
        return;
    }
    let mut best: Option<(f64, f64, f64, usize)> = None;
    for l in lines.iter() {
        if let Some(m) = line_metrics(l) {
            if best.map(|b| m.3 > b.3).unwrap_or(true) {
                best = Some(m);
            }
        }
    }
    let (g_ioi, g_density, g_energy) = best.map(|b| (b.0, b.1, b.2)).unwrap_or((400.0, 2.5, 1.0));

    for line in lines.iter_mut() {
        let count: usize = line.words.iter().map(|w| w.syllables.len()).sum();
        if count < 2 {
            continue;
        }
        let start = line.start_time_ms;
        let raw_end = line.end_time_ms;
        let (l_ioi, l_density, l_energy) =
            line_metrics(line).map(|m| (m.0, m.1, m.2)).unwrap_or((g_ioi, g_density, g_energy));
        let cap = 1200.0_f64.max(count as f64 * l_ioi * LINE_TAIL_FACTOR);
        let window = (raw_end - start).min(cap).min(MAX_LINE_TAIL_MS);
        if window <= 0.0 {
            continue;
        }

        let stressed_flags: Vec<bool> = {
            let flat: Vec<&Syllable> = line.words.iter().flat_map(|w| w.syllables.iter()).collect();
            (0..flat.len()).map(|i| is_stressed_syllable(&flat, i)).collect()
        };
        let ns = stressed_flags.iter().filter(|&&f| f).count();
        let nw = count - ns;
        let k = (l_density * l_energy).clamp(0.75, 1.6);
        let stress_w = 1.35 * k;
        let total_w = ns as f64 * stress_w + nw as f64;
        if total_w <= 0.0 {
            continue;
        }
        let mut base = window / total_w;
        let mut stressed_dur = stress_w * base;
        if ns > 0 && stressed_dur > 0.9 * window / ns as f64 {
            stressed_dur = 0.9 * window / ns as f64;
            base = (window - ns as f64 * stressed_dur) / (nw.max(1) as f64);
        }
        let mut durations: Vec<f64> = stressed_flags
            .iter()
            .map(|&st| if st { stressed_dur } else { base.max(120.0) })
            .collect();
        let total_dur: f64 = durations.iter().sum();
        if total_dur > window && total_dur > 0.0 {
            let scale = window / total_dur;
            for d in &mut durations {
                *d *= scale;
            }
        }

        let mut cur = line
            .words
            .first()
            .and_then(|w| w.syllables.first())
            .map(|s| s.start_time_ms)
            .unwrap_or(start);
        let mut idx = 0;
        let mut last_end = raw_end;
        for w in &mut line.words {
            for s in &mut w.syllables {
                let d = durations[idx];
                idx += 1;
                s.start_time_ms = cur;
                cur += d;
                s.end_time_ms = cur;
                s.is_extended = d >= EXTENDED_SYL_MS;
                last_end = s.end_time_ms;
            }
        }
        if let Some(last_s) = line.words.last_mut().and_then(|w| w.syllables.last_mut()) {
            last_s.end_time_ms = last_s.end_time_ms.max(start + window);
            last_end = last_s.end_time_ms;
        }
        line.end_time_ms = raw_end.max(last_end);
        for w in &mut line.words {
            if let (Some(f), Some(l)) = (w.syllables.first(), w.syllables.last()) {
                w.start_time_ms = f.start_time_ms;
                w.end_time_ms = l.end_time_ms;
            }
        }
    }
}

pub fn parse_lrc(lrc_text: &str) -> Vec<LyricLine> {
    static TAG_RE: OnceLock<Regex> = OnceLock::new();
    let tag_re = TAG_RE.get_or_init(|| Regex::new(r"\[(\d+):(\d{2})(?:\.(\d{1,3}))?\]").unwrap());

    let mut parsed: Vec<(f64, String)> = Vec::new();
    for line in lrc_text.trim().split('\n') {
        let raw_line = line.trim();
        let matches: Vec<_> = tag_re.captures_iter(raw_line).collect();
        if matches.is_empty() {
            continue;
        }
        let clean_txt = tag_re.replace_all(raw_line, "").trim().to_string();
        if clean_txt.is_empty() || clean_txt.starts_with("Chorus") || clean_txt.starts_with("Verse") {
            continue;
        }
        for cap in matches {
            let m: f64 = cap.get(1).and_then(|x| x.as_str().parse().ok()).unwrap_or(0.0);
            let s: f64 = cap.get(2).and_then(|x| x.as_str().parse().ok()).unwrap_or(0.0);
            let ms_part: f64 = match cap.get(3).map(|x| x.as_str()) {
                None => 0.0,
                Some(ms) if ms.len() == 1 => ms.parse::<f64>().unwrap_or(0.0) * 100.0,
                Some(ms) if ms.len() == 2 => ms.parse::<f64>().unwrap_or(0.0) * 10.0,
                Some(ms) => ms.parse::<f64>().unwrap_or(0.0),
            };
            parsed.push((m * 60_000.0 + s * 1000.0 + ms_part, clean_txt.clone()));
        }
    }
    parsed.sort_by(|a, b| a.0.total_cmp(&b.0));

    let mut result = Vec::with_capacity(parsed.len());
    for (i, (start, text)) in parsed.iter().enumerate() {
        let end = if i + 1 < parsed.len() {
            parsed[i + 1].0
        } else {
            start + 4500.0
        };
        let words: Vec<Word> = text
            .split_whitespace()
            .map(|tok| Word {
                text: tok.to_string(),
                start_time_ms: *start,
                end_time_ms: end,
                syllables: vec![Syllable {
                    text: tok.to_string(),
                    raw: None,
                    start_time_ms: *start,
                    end_time_ms: end,
                    is_extended: (end - start) >= EXTENDED_SYL_MS,
                    letters: None,
                }],
            })
            .collect();
        result.push(LyricLine {
            start_time_ms: *start,
            end_time_ms: end,
            text: text.clone(),
            words,
            is_background: is_backing_vocal_text(text),
            translation: None,
            transliteration: None,
            is_static: false,
        });
    }
    enrich_lrclib_word_timings(&mut result);
    result
}

fn parse_timed_aux_lrc(text: &str) -> Vec<(f64, String)> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"^\[(\d+):(\d+(?:\.\d+)?)\](.*)$").unwrap());
    let mut entries = Vec::new();
    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('{') {
            continue;
        }
        if let Some(cap) = re.captures(line) {
            let mins: f64 = cap.get(1).and_then(|m| m.as_str().parse().ok()).unwrap_or(0.0);
            let secs: f64 = cap.get(2).and_then(|m| m.as_str().parse().ok()).unwrap_or(0.0);
            let body = cap.get(3).map(|m| m.as_str().trim()).unwrap_or("");
            if !body.is_empty() {
                entries.push((mins * 60_000.0 + secs * 1000.0, body.to_string()));
            }
        }
    }
    entries.sort_by(|a, b| a.0.total_cmp(&b.0));
    entries
}

fn nearest_aux_text(entries: &[(f64, String)], target_ms: f64, max_diff_ms: f64) -> String {
    let mut best_text = "";
    let mut best_diff = max_diff_ms + 1.0;
    for (ts, txt) in entries {
        let diff = (ts - target_ms).abs();
        if diff < best_diff {
            best_diff = diff;
            best_text = txt.as_str();
        }
    }
    if best_diff <= max_diff_ms {
        best_text.to_string()
    } else {
        String::new()
    }
}

pub fn parse_yrc(text: &str, translation_text: &str, transliteration_text: &str) -> Vec<LyricLine> {
    static LINE_RE: OnceLock<Regex> = OnceLock::new();
    static WORD_RE: OnceLock<Regex> = OnceLock::new();
    let line_re = LINE_RE.get_or_init(|| Regex::new(r"^\[(\d+),(\d+)\](.*)$").unwrap());
    // Rust regex has no lookahead; match header `(start,dur,flag)` and slice between matches.
    let word_hdr_re = WORD_RE.get_or_init(|| Regex::new(r"\((\d+),(\d+),\d+\)").unwrap());

    if text.trim().is_empty() {
        return Vec::new();
    }
    let trans_entries = parse_timed_aux_lrc(translation_text);
    let roma_entries = parse_timed_aux_lrc(transliteration_text);
    let mut lines = Vec::new();

    for raw_line in text.lines() {
        let stripped = raw_line.trim();
        if stripped.is_empty() || stripped.starts_with('{') {
            continue;
        }
        let Some(cap) = line_re.captures(stripped) else {
            continue;
        };
        let line_start: f64 = cap.get(1).and_then(|m| m.as_str().parse().ok()).unwrap_or(0.0);
        let line_dur: f64 = cap.get(2).and_then(|m| m.as_str().parse::<f64>().ok()).unwrap_or(0.0).max(0.0);
        let payload = cap.get(3).map(|m| m.as_str()).unwrap_or("");

        let headers: Vec<_> = word_hdr_re.captures_iter(payload).collect();
        if headers.is_empty() {
            continue;
        }

        let mut words = Vec::new();
        let mut current_syls: Vec<Syllable> = Vec::new();
        let mut text_parts = Vec::new();

        for (idx, h) in headers.iter().enumerate() {
            let tok_start: f64 = h.get(1).and_then(|m| m.as_str().parse().ok()).unwrap_or(0.0);
            let mut tok_dur: f64 = h.get(2).and_then(|m| m.as_str().parse().ok()).unwrap_or(0.0);
            let txt_start = h.get(0).unwrap().end();
            let txt_end = if idx + 1 < headers.len() {
                headers[idx + 1].get(0).unwrap().start()
            } else {
                payload.len()
            };
            let raw_txt = &payload[txt_start..txt_end];

            if tok_dur <= 0.0 {
                if idx + 1 < headers.len() {
                    let next_start: f64 = headers[idx + 1]
                        .get(1)
                        .and_then(|m| m.as_str().parse().ok())
                        .unwrap_or(tok_start);
                    tok_dur = if next_start > tok_start {
                        (next_start - tok_start).max(1.0)
                    } else {
                        1.0
                    };
                } else {
                    tok_dur = 1.0;
                }
            }
            let tok_end = tok_start + tok_dur;
            text_parts.push(raw_txt);

            let cleaned = clean_syllable_text(raw_txt);
            if !cleaned.is_empty() {
                current_syls.push(Syllable {
                    text: cleaned,
                    raw: Some(raw_txt.to_string()),
                    start_time_ms: tok_start,
                    end_time_ms: tok_end,
                    is_extended: tok_dur >= EXTENDED_SYL_MS,
                    letters: None,
                });
            }
            if raw_txt != raw_txt.trim_end() && !current_syls.is_empty() {
                words.push(build_word(std::mem::take(&mut current_syls)));
            }
        }
        if !current_syls.is_empty() {
            words.push(build_word(current_syls));
        }

        let full_text = text_parts.concat().trim().to_string();
        if full_text.is_empty() || words.is_empty() {
            continue;
        }
        let last_end = words.last().map(|w| w.end_time_ms).unwrap_or(line_start);
        let mut line_end = (line_start + line_dur).max(last_end);
        if line_end <= line_start {
            line_end = line_start + 100.0;
        }

        let translation = if trans_entries.is_empty() {
            None
        } else {
            Some(nearest_aux_text(&trans_entries, line_start, 500.0))
        };
        let transliteration = if roma_entries.is_empty() {
            None
        } else {
            Some(nearest_aux_text(&roma_entries, line_start, 500.0))
        };

        lines.push(LyricLine {
            start_time_ms: line_start,
            end_time_ms: line_end,
            is_background: is_backing_vocal_text(&full_text),
            text: full_text,
            words,
            translation,
            transliteration,
            is_static: false,
        });
    }

    lines.sort_by(|a, b| {
        a.start_time_ms
            .total_cmp(&b.start_time_ms)
            .then_with(|| a.is_background.cmp(&b.is_background))
    });
    lines
}

pub fn parse_qrc(text: &str) -> Vec<LyricLine> {
    static META_RE: OnceLock<Regex> = OnceLock::new();
    static LINE_RE: OnceLock<Regex> = OnceLock::new();
    static WORD_RE: OnceLock<Regex> = OnceLock::new();
    let meta_re = META_RE.get_or_init(|| Regex::new(r"^\[([a-zA-Z]+):(.*)\]$").unwrap());
    let line_re = LINE_RE.get_or_init(|| Regex::new(r"^\[(\d+),(\d+)\](.*)$").unwrap());
    let word_re = WORD_RE.get_or_init(|| Regex::new(r"([^()]+?)\((\d+),(\d+)\)").unwrap());

    if text.trim().is_empty() {
        return Vec::new();
    }

    let mut offset_ms = 0.0_f64;
    let mut raw_lines = Vec::new();
    for raw_line in text.lines() {
        let stripped = raw_line.trim();
        if stripped.is_empty() {
            continue;
        }
        if let Some(cap) = meta_re.captures(stripped) {
            let key = cap.get(1).map(|m| m.as_str()).unwrap_or("");
            if !key.chars().all(|c| c.is_ascii_digit()) {
                if key.eq_ignore_ascii_case("offset") {
                    offset_ms = cap
                        .get(2)
                        .and_then(|m| m.as_str().trim().parse::<f64>().ok())
                        .unwrap_or(0.0);
                }
                continue;
            }
        }
        raw_lines.push(stripped);
    }

    let mut lines = Vec::new();
    for stripped in raw_lines {
        let Some(cap) = line_re.captures(stripped) else {
            continue;
        };
        let line_start =
            (cap.get(1).and_then(|m| m.as_str().parse::<f64>().ok()).unwrap_or(0.0) + offset_ms)
                .max(0.0);
        let line_dur = cap
            .get(2)
            .and_then(|m| m.as_str().parse::<f64>().ok())
            .unwrap_or(0.0)
            .max(0.0);
        let payload = cap.get(3).map(|m| m.as_str()).unwrap_or("");

        let tokens: Vec<_> = word_re.captures_iter(payload).collect();
        if tokens.is_empty() {
            continue;
        }

        let mut words = Vec::new();
        let mut current_syls: Vec<Syllable> = Vec::new();
        let mut text_parts = Vec::new();

        for (idx, tok) in tokens.iter().enumerate() {
            let raw_txt = tok.get(1).map(|m| m.as_str()).unwrap_or("");
            let tok_start = (tok
                .get(2)
                .and_then(|m| m.as_str().parse::<f64>().ok())
                .unwrap_or(0.0)
                + offset_ms)
                .max(0.0);
            let mut tok_dur = tok
                .get(3)
                .and_then(|m| m.as_str().parse::<f64>().ok())
                .unwrap_or(0.0);
            if tok_dur <= 0.0 {
                if idx + 1 < tokens.len() {
                    let next_start = (tokens[idx + 1]
                        .get(2)
                        .and_then(|m| m.as_str().parse::<f64>().ok())
                        .unwrap_or(0.0)
                        + offset_ms)
                        .max(0.0);
                    tok_dur = if next_start > tok_start {
                        (next_start - tok_start).max(1.0)
                    } else {
                        1.0
                    };
                } else {
                    tok_dur = 1.0;
                }
            }
            let tok_end = tok_start + tok_dur;
            text_parts.push(raw_txt);

            let cleaned = clean_syllable_text(raw_txt);
            if !cleaned.is_empty() {
                current_syls.push(Syllable {
                    text: cleaned,
                    raw: Some(raw_txt.to_string()),
                    start_time_ms: tok_start,
                    end_time_ms: tok_end,
                    is_extended: tok_dur >= EXTENDED_SYL_MS,
                    letters: None,
                });
            }
            if raw_txt != raw_txt.trim_end() && !current_syls.is_empty() {
                words.push(build_word(std::mem::take(&mut current_syls)));
            }
        }
        if !current_syls.is_empty() {
            words.push(build_word(current_syls));
        }

        let full_text = text_parts.concat().trim().to_string();
        if full_text.is_empty() || words.is_empty() {
            continue;
        }
        let last_end = words.last().map(|w| w.end_time_ms).unwrap_or(line_start);
        let mut line_end = (line_start + line_dur).max(last_end);
        if line_end <= line_start {
            line_end = line_start + 100.0;
        }

        lines.push(LyricLine {
            start_time_ms: line_start,
            end_time_ms: line_end,
            is_background: is_backing_vocal_text(&full_text),
            text: full_text,
            words,
            translation: None,
            transliteration: None,
            is_static: false,
        });
    }

    lines.sort_by(|a, b| {
        a.start_time_ms
            .total_cmp(&b.start_time_ms)
            .then_with(|| a.is_background.cmp(&b.is_background))
    });
    lines
}

fn json_f64(obj: &Value, keys: &[&str], default: f64) -> f64 {
    for k in keys {
        if let Some(v) = obj.get(*k) {
            if let Some(n) = v.as_f64() {
                return n;
            }
            if let Some(s) = v.as_str() {
                if let Ok(n) = s.parse::<f64>() {
                    return n;
                }
            }
        }
    }
    default
}

fn json_str<'a>(obj: &'a Value, keys: &[&str]) -> &'a str {
    for k in keys {
        if let Some(s) = obj.get(*k).and_then(|v| v.as_str()) {
            return s;
        }
    }
    ""
}

fn json_opt_str(obj: &Value, keys: &[&str]) -> Option<String> {
    for k in keys {
        if let Some(s) = obj.get(*k).and_then(|v| v.as_str()) {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn extract_letters(raw_syl: &Value, is_seconds: bool) -> Option<Vec<Letter>> {
    let arr = raw_syl
        .get("Letters")
        .or_else(|| raw_syl.get("letters"))
        .and_then(|v| v.as_array())
        .or_else(|| {
            raw_syl
                .get("LetterGroup")
                .or_else(|| raw_syl.get("letterGroup"))
                .or_else(|| raw_syl.get("Chars"))
                .or_else(|| raw_syl.get("chars"))
                .and_then(|g| {
                    g.as_array().or_else(|| {
                        g.get("Letters")
                            .or_else(|| g.get("letters"))
                            .and_then(|v| v.as_array())
                    })
                })
        })?;
    let scale = if is_seconds { 1000.0 } else { 1.0 };
    let mut out = Vec::new();
    for item in arr {
        if !item.is_object() {
            continue;
        }
        let txt = json_str(item, &["Text", "text", "Char", "char"]).to_string();
        let st = json_f64(item, &["StartTime", "startTime"], 0.0) * scale;
        let mut et = json_f64(item, &["EndTime", "endTime"], 0.0) * scale;
        if et <= st {
            et = st + 80.0;
        }
        out.push(Letter {
            text: txt,
            start_time_ms: st,
            end_time_ms: et,
        });
    }
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

pub fn detect_is_seconds(content: &[Value]) -> bool {
    let mut max_ts = 0.0_f64;
    let mut durations = Vec::new();

    for item in content {
        if !item.is_object() {
            continue;
        }
        let lead = item
            .get("Lead")
            .or_else(|| item.get("lead"))
            .filter(|v| v.is_object());
        let sylls = lead
            .and_then(|l| {
                l.get("Syllables")
                    .or_else(|| l.get("syllables"))
                    .or_else(|| l.get("Words"))
                    .or_else(|| l.get("words"))
            })
            .or_else(|| {
                item.get("Syllables")
                    .or_else(|| item.get("syllables"))
                    .or_else(|| item.get("Words"))
                    .or_else(|| item.get("words"))
            })
            .and_then(|v| v.as_array());
        if let Some(arr) = sylls {
            for s in arr {
                if !s.is_object() {
                    continue;
                }
                let st = json_f64(s, &["StartTime", "startTime"], 0.0);
                let et = json_f64(s, &["EndTime", "endTime"], st);
                max_ts = max_ts.max(st).max(et);
                if et > st {
                    durations.push(et - st);
                }
            }
        }
        let src = if item.get("StartTime").is_some() || item.get("startTime").is_some() {
            Some(item)
        } else {
            lead
        };
        let i_st = src
            .map(|s| json_f64(s, &["StartTime", "startTime"], 0.0))
            .unwrap_or(0.0);
        let src_e = if item.get("EndTime").is_some() || item.get("endTime").is_some() {
            Some(item)
        } else {
            lead
        };
        let i_et = src_e
            .map(|s| json_f64(s, &["EndTime", "endTime"], i_st))
            .unwrap_or(i_st);
        max_ts = max_ts.max(i_st).max(i_et);
        if i_et > i_st {
            durations.push(i_et - i_st);
        }
    }

    if !durations.is_empty() {
        durations.sort_by(|a, b| a.total_cmp(b));
        return durations[durations.len() / 2] < 15.0;
    }
    max_ts > 0.0 && max_ts < 5000.0
}

fn align_syllables_to_reference(syllables: &[RawSyllable], ref_text: &str) -> Vec<Word> {
    let tokens: Vec<&str> = ref_text.split_whitespace().collect();
    if tokens.is_empty() {
        return Vec::new();
    }
    let mut words = Vec::new();
    let mut w_idx = 0usize;
    let mut curr_sylls: Vec<Syllable> = Vec::new();
    let mut accum = String::new();

    for (i, s) in syllables.iter().enumerate() {
        let c_txt = clean_syllable_text(&s.raw_text);
        if c_txt.is_empty() {
            continue;
        }
        let mut s_obj = Syllable {
            text: c_txt.clone(),
            raw: Some(s.raw_text.clone()),
            start_time_ms: s.start_time_ms,
            end_time_ms: s.end_time_ms,
            is_extended: (s.end_time_ms - s.start_time_ms) >= EXTENDED_SYL_MS,
            letters: s.letters.clone(),
        };
        accum.push_str(&strip_to_word_apos(&c_txt));

        let target_token = tokens.get(w_idx).copied().unwrap_or("");
        let norm_target = strip_to_word_apos(target_token);
        let mut is_word_end = if norm_target.is_empty() {
            true
        } else {
            accum == norm_target || accum.len() >= norm_target.len()
        };

        let nxt = syllables[i + 1..]
            .iter()
            .find(|cand| !clean_syllable_text(&cand.raw_text).is_empty());

        if let Some(part) = s.is_part_of_word {
            if !part {
                is_word_end = true;
            } else {
                is_word_end = false;
                if !norm_target.is_empty() && accum == norm_target {
                    if let (Some(next_tok), Some(n_syl)) = (tokens.get(w_idx + 1), nxt) {
                        let norm_nxt = strip_to_word_apos(&clean_syllable_text(&n_syl.raw_text));
                        let norm_nt = strip_to_word_apos(next_tok);
                        if !norm_nxt.is_empty() && norm_nt.starts_with(&norm_nxt) {
                            is_word_end = true;
                        }
                    }
                }
            }
        }
        if s.raw_text.ends_with(' ') || s.raw_text.ends_with('\t') {
            is_word_end = true;
        }
        if is_word_end {
            if let Some(n_syl) = nxt {
                if n_syl.start_time_ms > s.end_time_ms {
                    s_obj.end_time_ms = n_syl.start_time_ms.min(s.end_time_ms + MAX_WORD_END_BORROW_MS);
                    s_obj.is_extended = (s_obj.end_time_ms - s_obj.start_time_ms) >= EXTENDED_SYL_MS;
                }
            }
            curr_sylls.push(s_obj);
            words.push(build_word(std::mem::take(&mut curr_sylls)));
            accum.clear();
            if w_idx < tokens.len() {
                w_idx += 1;
            }
        } else {
            curr_sylls.push(s_obj);
        }
    }

    for item in curr_sylls {
        words.push(build_word(vec![item]));
    }
    words
}

pub fn parse_spicy_body(body: &Value) -> (Vec<LyricLine>, usize) {
    if !body.is_object() {
        return (Vec::new(), 0);
    }
    let body_type = json_str(body, &["Type", "type"]).trim().to_lowercase();
    let is_static_body = body_type == "static";
    let content = body
        .get("Content")
        .or_else(|| body.get("content"))
        .and_then(|v| v.as_array())
        .filter(|a| !a.is_empty())
        .or_else(|| {
            body.get("Lines")
                .or_else(|| body.get("lines"))
                .and_then(|v| v.as_array())
        });
    let Some(content) = content else {
        return (Vec::new(), 0);
    };
    if content.is_empty() {
        return (Vec::new(), 0);
    }

    let is_seconds = if is_static_body {
        false
    } else {
        detect_is_seconds(content)
    };
    let scale = if is_seconds { 1000.0 } else { 1.0 };
    let mut total_syllables = 0usize;
    let mut parsed_lines = Vec::new();

    for item in content {
        if !item.is_object() {
            continue;
        }
        let item_opposite = item
            .get("OppositeAligned")
            .or_else(|| item.get("oppositeAligned"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        let mut vocal_tracks: Vec<(&Value, bool)> = Vec::new();
        let lead = item
            .get("Lead")
            .or_else(|| item.get("lead"))
            .filter(|v| v.is_object());
        if let Some(l) = lead {
            vocal_tracks.push((l, false));
        } else {
            vocal_tracks.push((item, false));
        }

        let bg_val = item
            .get("Background")
            .or_else(|| item.get("background"))
            .or_else(|| item.get("Backgrounds"))
            .or_else(|| item.get("backgrounds"))
            .or_else(|| lead.and_then(|l| l.get("Background").or_else(|| l.get("background"))));
        if let Some(bg) = bg_val {
            if let Some(arr) = bg.as_array() {
                for b in arr {
                    if b.is_object() {
                        vocal_tracks.push((b, true));
                    }
                }
            } else if bg.is_object() {
                vocal_tracks.push((bg, true));
            }
        }

        let fb_start = json_f64(item, &["StartTime", "startTime"], 0.0) * scale;
        let fb_end = json_f64(item, &["EndTime", "endTime"], 0.0) * scale;

        for (track_obj, is_bg_default) in vocal_tracks {
            let raw_words = track_obj
                .get("Words")
                .or_else(|| track_obj.get("words"))
                .and_then(|v| v.as_array());
            let raw_sylls = track_obj
                .get("Syllables")
                .or_else(|| track_obj.get("syllables"))
                .and_then(|v| v.as_array());

            let mut s_time = if track_obj.get("StartTime").is_some()
                || track_obj.get("startTime").is_some()
            {
                json_f64(track_obj, &["StartTime", "startTime"], 0.0) * scale
            } else {
                fb_start
            };
            if s_time == 0.0 {
                if let Some(first_s) = raw_sylls.and_then(|a| a.iter().find(|v| v.is_object())) {
                    if first_s.get("StartTime").is_some() || first_s.get("startTime").is_some() {
                        s_time = json_f64(first_s, &["StartTime", "startTime"], 0.0) * scale;
                    }
                }
            }
            let item_e_time =
                if track_obj.get("EndTime").is_some() || track_obj.get("endTime").is_some() {
                    json_f64(track_obj, &["EndTime", "endTime"], 0.0) * scale
                } else {
                    fb_end
                };

            let is_bg = is_bg_default
                || item_opposite
                || track_obj
                    .get("IsBackground")
                    .or_else(|| track_obj.get("isBackground"))
                    .or_else(|| track_obj.get("OppositeAligned"))
                    .or_else(|| track_obj.get("oppositeAligned"))
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);

            let translation = if is_bg {
                None
            } else {
                json_opt_str(
                    track_obj,
                    &[
                        "Translation",
                        "translation",
                        "TranslatedText",
                        "translatedText",
                        "Translated",
                    ],
                )
            };
            let transliteration = if is_bg {
                None
            } else {
                json_opt_str(
                    track_obj,
                    &[
                        "TransliteratedText",
                        "transliteratedText",
                        "Transliteration",
                        "transliteration",
                        "RomanizedText",
                        "romanizedText",
                    ],
                )
            };

            if is_static_body && raw_words.is_none() && raw_sylls.is_none() {
                let txt = json_str(track_obj, &["Text", "text"]).trim().to_string();
                if !txt.is_empty() {
                    parsed_lines.push(LyricLine {
                        start_time_ms: 0.0,
                        end_time_ms: 0.0,
                        is_background: is_bg || is_backing_vocal_text(&txt),
                        text: txt,
                        words: Vec::new(),
                        translation,
                        transliteration,
                        is_static: true,
                    });
                }
                continue;
            }

            // Path 1: Native Words
            if let Some(w_arr) = raw_words.filter(|a| !a.is_empty()) {
                let mut words = Vec::new();
                for w in w_arr {
                    if !w.is_object() {
                        continue;
                    }
                    let mut clean_s = Vec::new();
                    let w_sylls = w
                        .get("Syllables")
                        .or_else(|| w.get("syllables"))
                        .and_then(|v| v.as_array());
                    if let Some(ws) = w_sylls.filter(|a| !a.is_empty()) {
                        for s in ws {
                            if !s.is_object() {
                                continue;
                            }
                            let st = json_f64(s, &["StartTime", "startTime"], 0.0) * scale;
                            let mut et = json_f64(s, &["EndTime", "endTime"], 0.0) * scale;
                            if et <= st {
                                et = st + 350.0;
                            }
                            let raw = json_str(s, &["Text", "text", "word"]).to_string();
                            clean_s.push(Syllable {
                                text: clean_syllable_text(&raw),
                                raw: Some(raw),
                                start_time_ms: st,
                                end_time_ms: et,
                                is_extended: (et - st) >= EXTENDED_SYL_MS,
                                letters: extract_letters(s, is_seconds),
                            });
                            total_syllables += 1;
                        }
                    } else {
                        let st = json_f64(w, &["StartTime", "startTime"], 0.0) * scale;
                        let mut et = json_f64(w, &["EndTime", "endTime"], 0.0) * scale;
                        if et <= st {
                            et = st + 350.0;
                        }
                        let raw = json_str(w, &["Text", "text", "word"]).to_string();
                        clean_s.push(Syllable {
                            text: clean_syllable_text(&raw),
                            raw: Some(raw),
                            start_time_ms: st,
                            end_time_ms: et,
                            is_extended: (et - st) >= EXTENDED_SYL_MS,
                            letters: extract_letters(w, is_seconds),
                        });
                        total_syllables += 1;
                    }
                    if !clean_s.is_empty() {
                        words.push(build_word(clean_s));
                    }
                }
                let e_time = words.last().map(|w| w.end_time_ms).unwrap_or(s_time + 4000.0);
                let plain = words.iter().map(|w| w.text.as_str()).collect::<Vec<_>>().join(" ");
                parsed_lines.push(LyricLine {
                    start_time_ms: s_time,
                    end_time_ms: e_time,
                    is_background: is_bg || is_backing_vocal_text(&plain),
                    text: plain,
                    words,
                    translation,
                    transliteration,
                    is_static: false,
                });
                continue;
            }

            // Path 2: Flat Syllables
            let mut clean_sylls = Vec::new();
            let mut has_trailing = false;
            if let Some(s_arr) = raw_sylls {
                for s in s_arr {
                    if !s.is_object() {
                        continue;
                    }
                    let txt = json_str(s, &["Text", "text"]).to_string();
                    if txt.ends_with(' ') || txt.ends_with('\t') {
                        has_trailing = true;
                    }
                    let st = json_f64(s, &["StartTime", "startTime"], 0.0) * scale;
                    let mut et = json_f64(s, &["EndTime", "endTime"], 0.0) * scale;
                    if et <= st {
                        et = st + 350.0;
                    }
                    let is_part = s
                        .get("IsPartOfWord")
                        .or_else(|| s.get("isPartOfWord"))
                        .and_then(|v| v.as_bool());
                    clean_sylls.push(RawSyllable {
                        raw_text: txt,
                        start_time_ms: st,
                        end_time_ms: et,
                        letters: extract_letters(s, is_seconds),
                        is_part_of_word: is_part,
                    });
                    total_syllables += 1;
                }
            }

            let ref_text = json_str(track_obj, &["Text", "text"]).trim().to_string();
            let words = if has_trailing {
                fallback_segment_syllables(&clean_sylls)
            } else if !ref_text.is_empty() {
                let aligned = align_syllables_to_reference(&clean_sylls, &ref_text);
                if aligned.is_empty() {
                    fallback_segment_syllables(&clean_sylls)
                } else {
                    aligned
                }
            } else {
                fallback_segment_syllables(&clean_sylls)
            };

            let mut e_time = clean_sylls
                .last()
                .map(|s| s.end_time_ms)
                .unwrap_or_else(|| if item_e_time > s_time { item_e_time } else { s_time + 4000.0 });
            if !e_time.is_finite() || e_time <= s_time {
                e_time = s_time + 4000.0;
            }
            let plain = if !ref_text.is_empty() {
                ref_text
            } else {
                words.iter().map(|w| w.text.as_str()).collect::<Vec<_>>().join(" ")
            };
            parsed_lines.push(LyricLine {
                start_time_ms: s_time,
                end_time_ms: e_time,
                is_background: is_bg || is_backing_vocal_text(&plain),
                text: plain,
                words,
                translation,
                transliteration,
                is_static: false,
            });
        }
    }

    if !is_static_body {
        parsed_lines.sort_by(|a, b| a.start_time_ms.total_cmp(&b.start_time_ms));
    }
    (parsed_lines, total_syllables)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Deserialize)]
    struct FixtureFile {
        version: u32,
        cases: Vec<ParserCase>,
    }

    #[derive(Deserialize)]
    struct ParserCase {
        id: String,
        format: String,
        raw: String,
        #[serde(default)]
        translation_text: String,
        expected_lines: Vec<ExpectedLine>,
    }

    #[derive(Deserialize)]
    struct ExpectedLine {
        text: String,
        #[serde(rename = "startTimeMs")]
        start_time_ms: f64,
        #[serde(rename = "endTimeMs")]
        end_time_ms: Option<f64>,
        #[serde(rename = "isBackground")]
        is_background: Option<bool>,
        translation: Option<String>,
        #[serde(rename = "wordTexts")]
        word_texts: Option<Vec<String>>,
        words: Option<Vec<ExpectedWord>>,
    }

    #[derive(Deserialize)]
    struct ExpectedWord {
        #[serde(rename = "syllableTexts")]
        syllable_texts: Option<Vec<String>>,
    }

    #[test]
    fn parity_parser_cases_json() {
        let raw = include_str!("../../../tests/fixtures/parity/parser_cases.json");
        let fixture: FixtureFile = serde_json::from_str(raw).expect("valid parser_cases.json");
        assert_eq!(fixture.version, 1);
        assert_eq!(fixture.cases.len(), 7, "expected all 7 parser cases");

        for case in &fixture.cases {
            let lines = match case.format.as_str() {
                "lrc" => parse_lrc(&case.raw),
                "yrc" => parse_yrc(&case.raw, &case.translation_text, ""),
                "qrc" => parse_qrc(&case.raw),
                other => panic!("unknown format {other}"),
            };
            assert_eq!(lines.len(), case.expected_lines.len(), "{}: line count", case.id);
            for (actual, exp) in lines.iter().zip(&case.expected_lines) {
                assert_eq!(actual.text, exp.text, "{}: text", case.id);
                assert_eq!(
                    actual.start_time_ms.round(),
                    exp.start_time_ms,
                    "{}: startTimeMs",
                    case.id
                );
                if let Some(end) = exp.end_time_ms {
                    assert_eq!(actual.end_time_ms.round(), end, "{}: endTimeMs", case.id);
                }
                if let Some(bg) = exp.is_background {
                    assert_eq!(actual.is_background, bg, "{}: isBackground", case.id);
                }
                if let Some(ref tr) = exp.translation {
                    assert_eq!(
                        actual.translation.as_deref().unwrap_or(""),
                        tr.as_str(),
                        "{}: translation",
                        case.id
                    );
                }
                if let Some(ref wt) = exp.word_texts {
                    let got: Vec<&str> = actual.words.iter().map(|w| w.text.as_str()).collect();
                    let want: Vec<&str> = wt.iter().map(|s| s.as_str()).collect();
                    assert_eq!(got, want, "{}: wordTexts", case.id);
                }
                if let Some(ref ews) = exp.words {
                    assert_eq!(actual.words.len(), ews.len(), "{}: words len", case.id);
                    for (aw, ew) in actual.words.iter().zip(ews) {
                        if let Some(ref st) = ew.syllable_texts {
                            let got: Vec<&str> = aw.syllables.iter().map(|s| s.text.as_str()).collect();
                            let want: Vec<&str> = st.iter().map(|s| s.as_str()).collect();
                            assert_eq!(got, want, "{}: syllableTexts", case.id);
                        }
                    }
                }
            }
        }
    }
}
