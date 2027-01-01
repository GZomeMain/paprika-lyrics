//! BiniLyrics / LyricsPlus v2 provider matching `core/providers/binilyrics.py`.

use std::collections::HashSet;
use std::time::Duration;

use serde_json::{json, Value};

use crate::lyrics::parser::{build_word, clean_syllable_text};
use crate::lyrics::ttml::parse_ttml;
use crate::lyrics::{count_syllables, is_backing_vocal_text, LyricLine, Syllable, Word};
use crate::providers::{
    is_html_response, lines_look_corrupt, reqwest_to_http_resp, user_agent, HttpResponse,
    LyricResult, ProviderCooldown, TrackQuery,
};

pub const BINILYRICS_SOURCE_LABEL: &str = "BiniLyrics";
pub const BINILYRICS_URL: &str = "https://lyricsplus.binimum.org";

fn extract_songwriters(meta: &Value) -> Vec<String> {
    let arr = meta
        .get("songWriters")
        .or_else(|| meta.get("songwriters"))
        .and_then(|v| v.as_array());
    let Some(list) = arr else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in list {
        if let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
            if seen.insert(s.to_lowercase()) {
                out.push(s.to_string());
            }
        }
    }
    out
}

fn syllabus_to_words(syllabus: &[Value]) -> Vec<Word> {
    let mut words = Vec::new();
    let mut curr: Vec<Syllable> = Vec::new();

    for syl in syllabus {
        if !syl.is_object() {
            continue;
        }
        let raw_text = syl.get("text").and_then(|v| v.as_str()).unwrap_or("");
        if raw_text.is_empty() {
            continue;
        }
        if raw_text.starts_with(char::is_whitespace) && !curr.is_empty() {
            words.push(build_word(std::mem::take(&mut curr)));
        }
        let cleaned = clean_syllable_text(raw_text);
        if cleaned.is_empty() {
            if raw_text.ends_with(char::is_whitespace) && !curr.is_empty() {
                words.push(build_word(std::mem::take(&mut curr)));
            }
            continue;
        }
        let start_ms = syl.get("time").and_then(|v| v.as_f64()).unwrap_or(0.0);
        let dur_ms = syl.get("duration").and_then(|v| v.as_f64()).unwrap_or(0.0).max(0.0);
        let end_ms = start_ms + dur_ms;
        curr.push(Syllable {
            text: cleaned,
            raw: Some(raw_text.to_string()),
            start_time_ms: start_ms,
            end_time_ms: end_ms,
            is_extended: dur_ms >= 550.0,
            letters: None,
        });
        if raw_text.ends_with(char::is_whitespace) {
            words.push(build_word(std::mem::take(&mut curr)));
        }
    }
    if !curr.is_empty() {
        words.push(build_word(curr));
    }
    words
}

fn parse_kpoetools_lyrics(payload: &Value) -> (Vec<LyricLine>, Value) {
    let Some(raw_lines) = payload.get("lyrics").and_then(|v| v.as_array()) else {
        return (Vec::new(), json!({}));
    };
    let meta = payload
        .get("metadata")
        .filter(|v| v.is_object())
        .cloned()
        .unwrap_or_else(|| json!({}));
    let agents = meta.get("agents").and_then(|v| v.as_object());

    let mut lines = Vec::new();
    for item in raw_lines {
        if !item.is_object() {
            continue;
        }
        let mut line_start = item.get("time").and_then(|v| v.as_f64()).unwrap_or(0.0);
        let line_dur = item.get("duration").and_then(|v| v.as_f64()).unwrap_or(0.0).max(0.0);
        let mut line_end = line_start + line_dur;
        let mut line_text = item
            .get("text")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();

        let words = if let Some(syls) = item.get("syllabus").and_then(|v| v.as_array()) {
            let ws = syllabus_to_words(syls);
            if !ws.is_empty() {
                line_start = ws[0].start_time_ms;
                line_end = line_end.max(ws.last().unwrap().end_time_ms);
                if line_text.is_empty() {
                    line_text = ws.iter().map(|w| w.text.as_str()).collect::<Vec<_>>().join(" ");
                }
            }
            ws
        } else {
            Vec::new()
        };

        if line_text.is_empty() && words.is_empty() {
            continue;
        }
        let final_words = if words.is_empty() {
            vec![Word {
                text: line_text.clone(),
                start_time_ms: line_start,
                end_time_ms: line_end,
                syllables: vec![Syllable {
                    text: line_text.clone(),
                    raw: Some(line_text.clone()),
                    start_time_ms: line_start,
                    end_time_ms: line_end,
                    is_extended: (line_end - line_start) >= 550.0,
                    letters: None,
                }],
            }]
        } else {
            words
        };

        let is_bg = item
            .get("element")
            .and_then(|e| {
                let singer = e.get("singer").and_then(|s| s.as_str()).unwrap_or("");
                if !singer.is_empty() {
                    if let Some(a_type) = agents
                        .and_then(|ag| ag.get(singer))
                        .and_then(|a| a.get("type"))
                        .and_then(|t| t.as_str())
                    {
                        if matches!(a_type.to_ascii_lowercase().as_str(), "bg" | "background" | "other") {
                            return Some(true);
                        }
                    }
                }
                let et = e.get("type").and_then(|t| t.as_str()).unwrap_or("");
                if matches!(et.to_ascii_lowercase().as_str(), "bg" | "background") {
                    Some(true)
                } else {
                    None
                }
            })
            .unwrap_or_else(|| is_backing_vocal_text(&line_text));

        lines.push(LyricLine {
            start_time_ms: line_start,
            end_time_ms: line_end,
            text: line_text,
            words: final_words,
            is_background: is_bg,
            translation: None,
            transliteration: None,
            is_static: false,
        });
    }
    (lines, meta)
}

pub fn parse_response(
    resp: &HttpResponse,
    query: &TrackQuery,
    cooldown: &mut ProviderCooldown,
) -> Option<LyricResult> {
    if resp.status == 404 {
        return None;
    }
    if resp.status == 429 || resp.status == 503 {
        cooldown.trip_from_response(resp);
        return None;
    }
    if resp.status != 200 || is_html_response(resp) {
        return None;
    }

    let trimmed = resp.body_text.trim_start_matches('\u{feff}').trim_start();
    if trimmed.starts_with("<tt") {
        let (lines, meta) = parse_ttml(trimmed, true);
        if meta.error.is_empty() && !lines.is_empty() && !lines_look_corrupt(&lines) {
            let syls = count_syllables(&lines);
            return Some(LyricResult {
                lines,
                source: BINILYRICS_SOURCE_LABEL.to_string(),
                provider_id: "binilyrics".to_string(),
                timing: if syls > 0 { "Syllable" } else { "Line" }.to_string(),
                syllables: syls,
                attribution: json!({
                    "provider": "binilyrics",
                    "provider_label": BINILYRICS_SOURCE_LABEL,
                    "raw_source": "binilyrics",
                    "songwriters": [],
                    "maker": Value::Null,
                    "uploader": Value::Null,
                    "url": BINILYRICS_URL
                }),
                track_id: query.spotify_track_id.clone(),
                extra_diag: json!({}),
            });
        }
        return None;
    }

    let payload = resp.json()?;
    if let Some(ttml) = payload.get("ttml").and_then(|v| v.as_str()) {
        if ttml.trim_start().starts_with("<tt") {
            let (lines, meta) = parse_ttml(ttml.trim_start_matches('\u{feff}'), true);
            if meta.error.is_empty() && !lines.is_empty() && !lines_look_corrupt(&lines) {
                let syls = count_syllables(&lines);
                let url = payload
                    .get("sourceUrl")
                    .and_then(|v| v.as_str())
                    .unwrap_or(BINILYRICS_URL);
                return Some(LyricResult {
                    lines,
                    source: BINILYRICS_SOURCE_LABEL.to_string(),
                    provider_id: "binilyrics".to_string(),
                    timing: if syls > 0 { "Syllable" } else { "Line" }.to_string(),
                    syllables: syls,
                    attribution: json!({
                        "provider": "binilyrics",
                        "provider_label": BINILYRICS_SOURCE_LABEL,
                        "raw_source": "binilyrics",
                        "songwriters": [],
                        "maker": Value::Null,
                        "uploader": Value::Null,
                        "url": url
                    }),
                    track_id: query.spotify_track_id.clone(),
                    extra_diag: json!({}),
                });
            }
        }
    }

    let (lines, meta) = parse_kpoetools_lyrics(&payload);
    let has_timing = lines
        .iter()
        .any(|l| l.start_time_ms > 0.0 || l.end_time_ms > 0.0);
    if lines.is_empty() || !has_timing || lines_look_corrupt(&lines) {
        return None;
    }
    let is_line_only = payload
        .get("type")
        .and_then(|v| v.as_str())
        .map(|s| s.eq_ignore_ascii_case("line"))
        .unwrap_or(false);
    let syls = if is_line_only { 0 } else { count_syllables(&lines) };
    let url = meta
        .get("sourceUrl")
        .and_then(|v| v.as_str())
        .unwrap_or(BINILYRICS_URL);
    let raw_src = meta
        .get("source")
        .and_then(|v| v.as_str())
        .unwrap_or("binilyrics")
        .to_ascii_lowercase();

    Some(LyricResult {
        lines,
        source: BINILYRICS_SOURCE_LABEL.to_string(),
        provider_id: "binilyrics".to_string(),
        timing: if syls > 0 { "Syllable" } else { "Line" }.to_string(),
        syllables: syls,
        attribution: json!({
            "provider": "binilyrics",
            "provider_label": BINILYRICS_SOURCE_LABEL,
            "raw_source": raw_src,
            "songwriters": extract_songwriters(&meta),
            "maker": Value::Null,
            "uploader": Value::Null,
            "url": url
        }),
        track_id: query.spotify_track_id.clone(),
        extra_diag: json!({}),
    })
}

pub async fn fetch_http(
    client: &reqwest::Client,
    query: &TrackQuery,
    cooldown: &mut ProviderCooldown,
) -> Option<LyricResult> {
    let mut attempts: Vec<Vec<(&str, String)>> = Vec::new();
    if let Some(ref isrc) = query.isrc {
        if !isrc.trim().is_empty() {
            attempts.push(vec![("isrc", isrc.trim().to_string())]);
        }
    }
    let song = if query.clean_title.is_empty() {
        &query.title
    } else {
        &query.clean_title
    };
    let artist = if query.primary_artist.is_empty() {
        &query.artist
    } else {
        &query.primary_artist
    };
    if !song.trim().is_empty() && !artist.trim().is_empty() {
        let mut p = vec![
            ("title", song.trim().to_string()),
            ("artist", artist.trim().to_string()),
        ];
        if let Some(ref alb) = query.album {
            if !alb.trim().is_empty() {
                p.push(("album", alb.trim().to_string()));
            }
        }
        if let Some(d) = query.duration_ms.filter(|&d| d > 0.0) {
            p.push(("duration", ((d / 1000.0).round() as i64).to_string()));
        }
        attempts.push(p);
    }

    for params in attempts {
        let Ok(res) = client
            .get(format!("{BINILYRICS_URL}/v2/lyrics/get"))
            .header("User-Agent", user_agent())
            .timeout(Duration::from_secs(3))
            .query(&params)
            .send()
            .await
        else {
            return None;
        };
        let http_resp = reqwest_to_http_resp(res).await?;
        if let Some(hit) = parse_response(&http_resp, query, cooldown) {
            return Some(hit);
        }
        if cooldown.active() {
            return None;
        }
    }
    None
}
