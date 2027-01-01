//! Apple-Music / AMLL TTML parser using `roxmltree`, matching `core/ttml.py`.
//!
//! Verified against `../tests/fixtures/parity/ttml_cases.json`.

use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

use regex::Regex;
use roxmltree::{Document, Node};

use crate::lyrics::parser::{enrich_lrclib_word_timings, fallback_segment_syllables, RawSyllable};
use crate::lyrics::{is_backing_vocal_text, LyricLine, TtmlAgent, TtmlMeta, Word};

const ROLE_TRANSLATION: &str = "x-translation";
const ROLE_ROMAN: &str = "x-roman";
const ROLE_BG: &str = "x-bg";
const DEFAULT_FRAME_RATE: f64 = 30.0;
const MAX_SANE_MS: f64 = 6.0 * 60.0 * 60.0 * 1000.0;

#[derive(Debug, Clone)]
struct Leaf {
    text: String,
    begin: Option<f64>,
    end: Option<f64>,
    timed: bool,
    role: String,
    group: Option<usize>,
    seq: usize,
}

fn local_name(name: &str) -> String {
    name.rsplit('}')
        .next()
        .unwrap_or(name)
        .rsplit(':')
        .next()
        .unwrap_or(name)
        .to_ascii_lowercase()
}

fn attr_local<'a>(node: Node<'a, 'a>, key: &str) -> Option<&'a str> {
    node.attributes()
        .find(|a| local_name(a.name()) == key)
        .map(|a| a.value())
}

fn norm_ws(text: &str) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\s+").unwrap())
        .replace_all(text, " ")
        .trim()
        .to_string()
}

fn norm_ws_keep_trailing(text: &str) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    let raw = text.replace('\t', " ");
    if raw.trim().is_empty() {
        return String::new();
    }
    let trailing = if raw.ends_with(' ') || raw.ends_with('\n') {
        " "
    } else {
        ""
    };
    let collapsed = RE.get_or_init(|| Regex::new(r"\s+").unwrap()).replace_all(&raw, " ");
    format!("{}{trailing}", collapsed.trim())
}

fn clamp_ms(ms: f64) -> Option<f64> {
    if !ms.is_finite() {
        return None;
    }
    if ms < 0.0 {
        Some(0.0)
    } else {
        Some(ms.min(MAX_SANE_MS))
    }
}

pub fn parse_time(value: Option<&str>, frame_rate: f64) -> Option<f64> {
    static OFFSET_RE: OnceLock<Regex> = OnceLock::new();
    let raw = value?.trim();
    if raw.is_empty() {
        return None;
    }
    let offset_re = OFFSET_RE.get_or_init(|| {
        Regex::new(r"(?i)^([+-]?\d+(?:\.\d+)?)(h|ms|m|s|f|t)$").unwrap()
    });
    let rate = if frame_rate > 0.0 {
        frame_rate
    } else {
        DEFAULT_FRAME_RATE
    };
    if let Some(cap) = offset_re.captures(raw) {
        let amount: f64 = cap.get(1)?.as_str().parse().ok()?;
        let unit = cap.get(2)?.as_str().to_ascii_lowercase();
        let scale = match unit.as_str() {
            "h" => 3_600_000.0,
            "m" => 60_000.0,
            "s" => 1000.0,
            "ms" => 1.0,
            "f" | "t" => 1000.0 / rate,
            _ => return None,
        };
        return clamp_ms(amount * scale);
    }

    let parts: Vec<&str> = raw.split(':').collect();
    match parts.len() {
        1 => parts[0].parse::<f64>().ok().and_then(|s| clamp_ms(s * 1000.0)),
        2 | 3 => {
            let mut total = 0.0;
            for p in parts {
                let v = p.parse::<f64>().ok()?;
                total = total * 60.0 + v;
            }
            clamp_ms(total * 1000.0)
        }
        4 => {
            let h = parts[0].parse::<f64>().ok()?;
            let m = parts[1].parse::<f64>().ok()?;
            let s = parts[2].parse::<f64>().ok()?;
            let f = parts[3].parse::<f64>().ok()?;
            clamp_ms((h * 3600.0 + m * 60.0 + s) * 1000.0 + f * (1000.0 / rate))
        }
        _ => None,
    }
}

fn iter_text(node: Node<'_, '_>) -> String {
    let mut out = String::new();
    for desc in node.descendants() {
        if desc.is_text() {
            if let Some(t) = desc.text() {
                out.push_str(t);
            }
        }
    }
    out
}

fn plain_text(node: Node<'_, '_>, skip_roles: &[&str]) -> String {
    let mut out = String::new();
    for child in node.children() {
        if child.is_text() {
            if let Some(t) = child.text() {
                out.push_str(t);
            }
        } else if child.is_element() {
            if local_name(child.tag_name().name()) == "span" {
                let r = attr_local(child, "role").unwrap_or("").to_ascii_lowercase();
                if skip_roles.contains(&r.as_str()) {
                    continue;
                }
            }
            out.push_str(&plain_text(child, skip_roles));
        }
    }
    out
}

fn has_time(span: Node<'_, '_>, frame_rate: f64) -> bool {
    parse_time(attr_local(span, "begin"), frame_rate).is_some()
        || parse_time(attr_local(span, "end"), frame_rate).is_some()
}

fn add_space(leaf: Option<&mut Leaf>) {
    if let Some(lf) = leaf {
        if !lf.text.ends_with(' ') && !lf.text.ends_with('\t') {
            lf.text.push(' ');
        }
    }
}

struct WalkCtx<'a> {
    frame_rate: f64,
    leaves: &'a mut Vec<Leaf>,
    groups: &'a mut usize,
}

fn walk_spans(
    el: Node<'_, '_>,
    role: &str,
    default_begin: Option<f64>,
    default_end: Option<f64>,
    group: Option<usize>,
    ctx: &mut WalkCtx<'_>,
) {
    let children: Vec<Node<'_, '_>> = el.children().collect();
    for (idx, child) in children.iter().enumerate() {
        if !child.is_element() || local_name(child.tag_name().name()) != "span" {
            continue;
        }
        let child_role = attr_local(*child, "role")
            .filter(|s| !s.is_empty())
            .unwrap_or(role)
            .to_ascii_lowercase();
        let own_begin = parse_time(attr_local(*child, "begin"), ctx.frame_rate);
        let own_end = parse_time(attr_local(*child, "end"), ctx.frame_rate);
        let begin = own_begin.or(default_begin);
        let end = own_end.or(default_end);

        let before = ctx.leaves.len();
        let has_timed_children = child.children().any(|g| {
            g.is_element()
                && local_name(g.tag_name().name()) == "span"
                && has_time(g, ctx.frame_rate)
        });
        if has_timed_children {
            *ctx.groups += 1;
            let gid = *ctx.groups;
            walk_spans(*child, &child_role, begin, end, Some(gid), ctx);
        } else {
            let text = iter_text(*child);
            if !text.trim().is_empty() {
                ctx.leaves.push(Leaf {
                    text: norm_ws_keep_trailing(&text),
                    begin,
                    end,
                    timed: own_begin.is_some() || own_end.is_some(),
                    role: child_role,
                    group,
                    seq: 0,
                });
            } else {
                add_space(ctx.leaves.last_mut());
            }
        }

        // In roxmltree, `child.tail` is the immediately following text sibling node.
        if let Some(next) = children.get(idx + 1) {
            if next.is_text() {
                if let Some(tail) = next.text() {
                    if !tail.is_empty() {
                        if tail.trim().is_empty() {
                            if ctx.leaves.len() > before {
                                add_space(ctx.leaves.last_mut());
                            }
                        } else {
                            if tail.chars().next().map(|c| c.is_whitespace()).unwrap_or(false)
                                && ctx.leaves.len() > before
                            {
                                add_space(ctx.leaves.last_mut());
                            }
                            ctx.leaves.push(Leaf {
                                text: norm_ws_keep_trailing(tail),
                                begin: default_begin,
                                end: default_end,
                                timed: false,
                                role: role.to_string(),
                                group,
                                seq: 0,
                            });
                        }
                    }
                }
            }
        }
    }
}

fn split_leaf(leaf: &Leaf) -> Vec<Leaf> {
    let tokens: Vec<&str> = leaf.text.split_whitespace().collect();
    if tokens.len() <= 1 {
        return vec![leaf.clone()];
    }
    let has_trail = leaf.text.ends_with(' ');
    match (leaf.begin, leaf.end) {
        (Some(begin), Some(end)) if end > begin => {
            let weights: Vec<f64> = tokens.iter().map(|t| t.chars().count().max(1) as f64).collect();
            let total: f64 = weights.iter().sum();
            let mut cursor = begin;
            let mut out = Vec::with_capacity(tokens.len());
            for (i, tok) in tokens.iter().enumerate() {
                let dur = (end - begin) * weights[i] / total;
                let suffix = if i + 1 < tokens.len() || has_trail {
                    " "
                } else {
                    ""
                };
                out.push(Leaf {
                    text: format!("{tok}{suffix}"),
                    begin: Some(cursor),
                    end: Some(cursor + dur),
                    timed: leaf.timed,
                    role: leaf.role.clone(),
                    group: leaf.group,
                    seq: leaf.seq,
                });
                cursor += dur;
            }
            out
        }
        _ => tokens
            .iter()
            .enumerate()
            .map(|(i, tok)| {
                let suffix = if i + 1 < tokens.len() || has_trail {
                    " "
                } else {
                    ""
                };
                Leaf {
                    text: format!("{tok}{suffix}"),
                    ..leaf.clone()
                }
            })
            .collect(),
    }
}

fn syllables_from_leaves(
    leaves: &[Leaf],
    line_begin: Option<f64>,
    line_end: Option<f64>,
    explicit_word_spaces: bool,
) -> Vec<RawSyllable> {
    let mut pieces = Vec::new();
    for (seq, leaf) in leaves.iter().enumerate() {
        for mut piece in split_leaf(leaf) {
            piece.seq = seq;
            pieces.push(piece);
        }
    }

    let mut out = Vec::with_capacity(pieces.len());
    for (i, leaf) in pieces.iter().enumerate() {
        let begin = leaf.begin.or(line_begin).unwrap_or(0.0);
        let mut end = match leaf.end {
            Some(e) if e > begin => e,
            _ => pieces[i + 1..]
                .iter()
                .filter_map(|c| c.begin)
                .find(|&b| b > begin)
                .unwrap_or_else(|| match line_end {
                    Some(le) if le > begin => le.max(begin + 100.0),
                    _ => begin + 100.0,
                }),
        };
        if let Some(le) = line_end {
            if end > le + 0.5 {
                end = le;
            }
        }
        if end <= begin {
            end = begin + 100.0;
        }
        let is_part = {
            if pieces.get(i + 1).map(|f| f.seq == leaf.seq).unwrap_or(false) {
                Some(false)
            } else if leaf.group.is_none() {
                None
            } else {
                Some(pieces[i + 1..].iter().any(|l| l.group == leaf.group))
            }
        };
        out.push(RawSyllable {
            raw_text: leaf.text.clone(),
            start_time_ms: begin,
            end_time_ms: end,
            letters: None,
            is_part_of_word: is_part,
        });
    }

    if explicit_word_spaces && out.len() > 1 {
        let last = out.len() - 1;
        for s in &mut out[..last] {
            if s.is_part_of_word.is_none()
                && !s.raw_text.ends_with(' ')
                && !s.raw_text.ends_with('\t')
            {
                s.is_part_of_word = Some(true);
            }
        }
    }
    out
}

fn detect_explicit_word_spaces(container: Node<'_, '_>) -> bool {
    let mut has_space_tail = false;
    let mut has_adjacent_no_space = false;

    fn scan(
        parent: Node<'_, '_>,
        has_space_tail: &mut bool,
        has_adjacent_no_space: &mut bool,
    ) {
        let raw_children: Vec<Node<'_, '_>> = parent.children().collect();
        let span_indices: Vec<usize> = raw_children
            .iter()
            .enumerate()
            .filter(|(_, c)| c.is_element() && local_name(c.tag_name().name()) == "span")
            .map(|(i, _)| i)
            .collect();

        for (pos, &ci) in span_indices.iter().enumerate() {
            let child = raw_children[ci];
            let text = iter_text(child);
            let tail = raw_children
                .get(ci + 1)
                .filter(|n| n.is_text())
                .and_then(|n| n.text())
                .unwrap_or("");
            if pos + 1 < span_indices.len() {
                if !tail.is_empty() {
                    if tail.trim().is_empty() && !tail.contains('\n') && !tail.contains('\r') {
                        *has_space_tail = true;
                    }
                } else if !text.trim().is_empty()
                    && !text.chars().last().map(|c| c.is_whitespace()).unwrap_or(false)
                {
                    *has_adjacent_no_space = true;
                }
            }
            if *has_space_tail && *has_adjacent_no_space {
                return;
            }
            scan(child, has_space_tail, has_adjacent_no_space);
            if *has_space_tail && *has_adjacent_no_space {
                return;
            }
        }
    }

    for p in container.descendants() {
        if p.is_element() && local_name(p.tag_name().name()) == "p" {
            scan(p, &mut has_space_tail, &mut has_adjacent_no_space);
            if has_space_tail && has_adjacent_no_space {
                return true;
            }
        }
    }
    false
}

fn words_for(syllables: &[RawSyllable], text_fallback: &str) -> Vec<Word> {
    let words = fallback_segment_syllables(syllables);
    if !words.is_empty() {
        return words;
    }
    let fb: Vec<RawSyllable> = text_fallback
        .split_whitespace()
        .map(|tok| RawSyllable {
            raw_text: format!("{tok} "),
            start_time_ms: 0.0,
            end_time_ms: 100.0,
            letters: None,
            is_part_of_word: None,
        })
        .collect();
    fallback_segment_syllables(&fb)
}

struct AuxMaps {
    translation: HashMap<String, String>,
    transliteration: HashMap<String, String>,
    translation_lang: String,
    transliteration_lang: String,
}

fn aux_maps(head: Option<Node<'_, '_>>) -> AuxMaps {
    let mut maps = AuxMaps {
        translation: HashMap::new(),
        transliteration: HashMap::new(),
        translation_lang: String::new(),
        transliteration_lang: String::new(),
    };
    let Some(head) = head else {
        return maps;
    };
    for container in head.descendants().filter(|n| n.is_element()) {
        let cname = local_name(container.tag_name().name());
        let is_trans = match cname.as_str() {
            "translations" => true,
            "transliterations" => false,
            _ => continue,
        };
        let child_tag = if is_trans { "translation" } else { "transliteration" };
        for track in container
            .children()
            .filter(|n| n.is_element() && local_name(n.tag_name().name()) == child_tag)
        {
            let mut entries = HashMap::new();
            for text_el in track
                .descendants()
                .filter(|n| n.is_element() && local_name(n.tag_name().name()) == "text")
            {
                if let Some(lk) = attr_local(text_el, "for") {
                    let val = norm_ws(&iter_text(text_el));
                    if !lk.is_empty() && !val.is_empty() {
                        entries.entry(lk.trim().to_ascii_uppercase()).or_insert(val);
                    }
                }
            }
            if !entries.is_empty() {
                if is_trans && maps.translation.is_empty() {
                    maps.translation = entries;
                    maps.translation_lang = attr_local(track, "lang").unwrap_or("").to_string();
                } else if !is_trans && maps.transliteration.is_empty() {
                    maps.transliteration = entries;
                    maps.transliteration_lang = attr_local(track, "lang").unwrap_or("").to_string();
                }
            }
        }
    }
    maps
}

fn capitalize_first(s: &str) -> String {
    let mut chars = s.chars();
    match chars.next() {
        None => String::new(),
        Some(f) => f.to_uppercase().collect::<String>() + &chars.as_str().to_lowercase(),
    }
}

fn extract_meta(
    root: Node<'_, '_>,
    head: Option<Node<'_, '_>>,
    body: Option<Node<'_, '_>>,
    meta: &mut TtmlMeta,
) {
    meta.lang = attr_local(root, "lang").unwrap_or("").to_string();
    meta.timing_declared = capitalize_first(attr_local(root, "timing").unwrap_or(""));

    let mut amll: HashMap<String, Vec<String>> = HashMap::new();
    let mut agents: Vec<TtmlAgent> = Vec::new();
    let mut legacy: HashMap<String, String> = HashMap::new();

    if let Some(h) = head {
        for el in h.descendants().filter(|n| n.is_element()) {
            let name = local_name(el.tag_name().name());
            match name.as_str() {
                "meta" => {
                    let k = attr_local(el, "key").unwrap_or("").trim().to_ascii_lowercase();
                    let v = attr_local(el, "value").unwrap_or("").trim().to_string();
                    if !k.is_empty() && !v.is_empty() {
                        amll.entry(k).or_default().push(v);
                    }
                }
                "title" => {
                    if meta.title.is_empty() {
                        meta.title = norm_ws(&iter_text(el));
                    }
                }
                "agent" => {
                    let mut agent = TtmlAgent {
                        id: attr_local(el, "id").unwrap_or("").to_string(),
                        agent_type: attr_local(el, "type").unwrap_or("").to_string(),
                        name: String::new(),
                    };
                    for child in el.descendants().filter(|n| n.is_element()) {
                        if local_name(child.tag_name().name()) == "name" {
                            agent.name = norm_ws(&iter_text(child));
                            break;
                        }
                    }
                    agents.push(agent);
                }
                "songname" | "songtitle" | "artistname" | "albumname" => {
                    legacy.entry(name).or_insert_with(|| norm_ws(&iter_text(el)));
                }
                _ => {}
            }
        }
    }

    let mut seen = HashSet::new();
    let mut artist_names = Vec::new();
    for a in &agents {
        if a.name.is_empty() || a.id.eq_ignore_ascii_case("v1000") {
            continue;
        }
        if seen.insert(a.name.clone()) {
            artist_names.push(a.name.clone());
        }
    }

    meta.agents = agents.into_iter().filter(|a| !a.name.is_empty()).collect();
    meta.spotify_id = amll
        .get("spotifyid")
        .and_then(|v| v.first())
        .cloned()
        .unwrap_or_default();
    meta.apple_music_id = amll
        .get("applemusicid")
        .and_then(|v| v.first())
        .cloned()
        .unwrap_or_default();

    if meta.title.is_empty() {
        meta.title = amll
            .get("musicname")
            .and_then(|v| v.first())
            .cloned()
            .or_else(|| legacy.get("songname").cloned())
            .or_else(|| legacy.get("songtitle").cloned())
            .unwrap_or_default();
    }
    meta.artist = if let Some(list) = amll.get("artists").filter(|v| !v.is_empty()) {
        list.join(", ")
    } else if !artist_names.is_empty() {
        artist_names.join(", ")
    } else {
        legacy.get("artistname").cloned().unwrap_or_default()
    };
    meta.album = amll
        .get("album")
        .and_then(|v| v.first())
        .cloned()
        .or_else(|| legacy.get("albumname").cloned())
        .unwrap_or_default();

    meta.duration_ms = body
        .and_then(|b| parse_time(attr_local(b, "dur"), DEFAULT_FRAME_RATE))
        .or_else(|| parse_time(attr_local(root, "dur"), DEFAULT_FRAME_RATE));
}

pub fn parse_ttml(text: &str, explicit_word_spaces: bool) -> (Vec<LyricLine>, TtmlMeta) {
    let mut meta = TtmlMeta::default();
    if text.trim().is_empty() {
        meta.error = "empty file".to_string();
        return (Vec::new(), meta);
    }

    let cleaned = text.trim_start_matches('\u{feff}');
    let doc = match Document::parse(cleaned) {
        Ok(d) => d,
        Err(err) => {
            meta.error = format!("not valid XML ({err})");
            return (Vec::new(), meta);
        }
    };

    let root = doc.root_element();
    let root_local = local_name(root.tag_name().name());
    if root_local != "tt" {
        meta.error = format!(
            "not a TTML document (root <{}>)",
            if root_local.is_empty() { "?" } else { &root_local }
        );
        return (Vec::new(), meta);
    }

    let frame_rate = attr_local(root, "framerate")
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|&f| f > 0.0)
        .unwrap_or(DEFAULT_FRAME_RATE);

    let head = root
        .children()
        .find(|n| n.is_element() && local_name(n.tag_name().name()) == "head");
    let body = root
        .children()
        .find(|n| n.is_element() && local_name(n.tag_name().name()) == "body");

    extract_meta(root, head, body, &mut meta);
    let aux = aux_maps(head);
    meta.translation_lang = aux.translation_lang;
    meta.transliteration_lang = aux.transliteration_lang;

    let forced_line = meta.timing_declared.eq_ignore_ascii_case("line");
    let containers = body.unwrap_or(root);
    let use_explicit_spaces = explicit_word_spaces || detect_explicit_word_spaces(containers);

    let mut lines = Vec::new();
    let mut word_timed = false;
    let non_vocal = [ROLE_TRANSLATION, ROLE_ROMAN, ROLE_BG];

    for p in containers.descendants() {
        if !p.is_element() || local_name(p.tag_name().name()) != "p" {
            continue;
        }
        let p_begin = parse_time(attr_local(p, "begin"), frame_rate);
        let p_end = parse_time(attr_local(p, "end"), frame_rate);
        let line_key = attr_local(p, "key").unwrap_or("").trim().to_ascii_uppercase();

        let mut leaves = Vec::new();
        let mut groups = 0usize;
        let mut wctx = WalkCtx {
            frame_rate,
            leaves: &mut leaves,
            groups: &mut groups,
        };
        walk_spans(p, "", p_begin, p_end, None, &mut wctx);

        if leaves.iter().any(|l| l.timed) {
            word_timed = true;
        }

        let lead: Vec<Leaf> = leaves
            .iter()
            .filter(|l| !non_vocal.contains(&l.role.as_str()))
            .cloned()
            .collect();
        let bg: Vec<Leaf> = leaves
            .iter()
            .filter(|l| l.role == ROLE_BG)
            .cloned()
            .collect();
        let inline_translation = leaves
            .iter()
            .filter(|l| l.role == ROLE_TRANSLATION)
            .map(|l| norm_ws(&l.text))
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" / ");
        let inline_roman = leaves
            .iter()
            .filter(|l| l.role == ROLE_ROMAN)
            .map(|l| norm_ws(&l.text))
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" / ");

        let line_text = norm_ws(&plain_text(p, &non_vocal));
        if line_text.is_empty() && lead.is_empty() && bg.is_empty() {
            continue;
        }

        let span_begin = leaves.iter().filter_map(|l| l.begin).reduce(f64::min);
        let span_end = leaves.iter().filter_map(|l| l.end).reduce(f64::max);
        let Some(begin) = p_begin.or(span_begin) else {
            continue;
        };
        let end = match p_end.or(span_end) {
            Some(e) if e > begin => e,
            _ => (begin + 400.0).max(span_end.unwrap_or(0.0)),
        };

        let words = if !lead.is_empty() {
            let sylls = syllables_from_leaves(&lead, Some(begin), Some(end), use_explicit_spaces);
            words_for(&sylls, &line_text)
        } else {
            let synth_leaves: Vec<Leaf> = line_text
                .split_whitespace()
                .map(|tok| Leaf {
                    text: format!("{tok} "),
                    begin: Some(begin),
                    end: Some(end),
                    timed: false,
                    role: String::new(),
                    group: None,
                    seq: 0,
                })
                .collect();
            let sylls = syllables_from_leaves(&synth_leaves, Some(begin), Some(end), false);
            words_for(&sylls, &line_text)
        };

        if !words.is_empty() || !line_text.is_empty() {
            let text_out = if line_text.is_empty() {
                words.iter().map(|w| w.text.as_str()).collect::<Vec<_>>().join(" ")
            } else {
                line_text.clone()
            };
            let translation = if !inline_translation.is_empty() {
                inline_translation
            } else {
                aux.translation.get(&line_key).cloned().unwrap_or_default()
            };
            let transliteration = if !inline_roman.is_empty() {
                inline_roman
            } else {
                aux.transliteration.get(&line_key).cloned().unwrap_or_default()
            };
            lines.push(LyricLine {
                start_time_ms: begin,
                end_time_ms: end,
                is_background: is_backing_vocal_text(&text_out),
                text: text_out,
                words,
                translation: Some(translation),
                transliteration: Some(transliteration),
                is_static: false,
            });
        }

        if !bg.is_empty() {
            let bg_begin = bg.iter().filter_map(|l| l.begin).reduce(f64::min).unwrap_or(begin);
            let mut bg_end = bg.iter().filter_map(|l| l.end).reduce(f64::max).unwrap_or(end);
            if bg_end <= bg_begin {
                bg_end = bg_begin + 400.0;
            }
            let bg_sylls =
                syllables_from_leaves(&bg, Some(bg_begin), Some(bg_end), use_explicit_spaces);
            let bg_raw = norm_ws(&bg.iter().map(|l| l.text.as_str()).collect::<Vec<_>>().join(" "));
            let bg_words = words_for(&bg_sylls, &bg_raw);
            if !bg_words.is_empty() {
                let bg_text = bg_words.iter().map(|w| w.text.as_str()).collect::<Vec<_>>().join(" ");
                lines.push(LyricLine {
                    start_time_ms: bg_begin,
                    end_time_ms: bg_end,
                    text: bg_text,
                    words: bg_words,
                    is_background: true,
                    translation: Some(String::new()),
                    transliteration: Some(String::new()),
                    is_static: false,
                });
            }
        }
    }

    if lines.is_empty() {
        if meta.error.is_empty() {
            meta.error = "no lyric lines found".to_string();
        }
        meta.timing.clear();
        return (Vec::new(), meta);
    }

    lines.sort_by(|a, b| {
        a.start_time_ms
            .total_cmp(&b.start_time_ms)
            .then_with(|| a.is_background.cmp(&b.is_background))
    });

    if meta.duration_ms.is_none() {
        meta.duration_ms = lines.iter().map(|l| l.end_time_ms).reduce(f64::max);
    }

    word_timed = word_timed && !forced_line;
    if !word_timed {
        enrich_lrclib_word_timings(&mut lines);
    }
    meta.timing = if word_timed { "Word" } else { "Line" }.to_string();
    (lines, meta)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Deserialize)]
    struct FixtureFile {
        version: u32,
        cases: Vec<TtmlCase>,
    }

    #[derive(Deserialize)]
    struct TtmlCase {
        id: String,
        xml: String,
        expected_meta: ExpectedMeta,
        expected_lines: Vec<ExpectedLine>,
    }

    #[derive(Deserialize)]
    struct ExpectedMeta {
        title: Option<String>,
        artist: Option<String>,
        timing: Option<String>,
        lang: Option<String>,
        translation_lang: Option<String>,
        error: Option<String>,
        #[serde(rename = "errorContains")]
        error_contains: Option<String>,
        agents: Option<Vec<TtmlAgent>>,
    }

    #[derive(Deserialize)]
    struct ExpectedLine {
        text: String,
        #[serde(rename = "startTimeMs")]
        start_time_ms: f64,
        #[serde(rename = "endTimeMs")]
        end_time_ms: f64,
        #[serde(rename = "isBackground")]
        is_background: bool,
        translation: Option<String>,
        transliteration: Option<String>,
        #[serde(rename = "wordTexts")]
        word_texts: Option<Vec<String>>,
        words: Option<Vec<ExpectedWord>>,
    }

    #[derive(Deserialize)]
    struct ExpectedWord {
        text: String,
        #[serde(rename = "startTimeMs")]
        start_time_ms: f64,
        #[serde(rename = "endTimeMs")]
        end_time_ms: f64,
        #[serde(rename = "syllableTexts")]
        syllable_texts: Option<Vec<String>>,
    }

    #[test]
    fn parity_ttml_cases_json() {
        let raw = include_str!("../../../tests/fixtures/parity/ttml_cases.json");
        let fixture: FixtureFile = serde_json::from_str(raw).expect("valid ttml_cases.json");
        assert_eq!(fixture.version, 1);
        assert_eq!(fixture.cases.len(), 7, "expected all 7 TTML cases");

        for case in &fixture.cases {
            let (lines, meta) = parse_ttml(&case.xml, false);
            let em = &case.expected_meta;
            if let Some(ref v) = em.title {
                assert_eq!(&meta.title, v, "{}: meta.title", case.id);
            }
            if let Some(ref v) = em.artist {
                assert_eq!(&meta.artist, v, "{}: meta.artist", case.id);
            }
            if let Some(ref v) = em.timing {
                assert_eq!(&meta.timing, v, "{}: meta.timing", case.id);
            }
            if let Some(ref v) = em.lang {
                assert_eq!(&meta.lang, v, "{}: meta.lang", case.id);
            }
            if let Some(ref v) = em.translation_lang {
                assert_eq!(&meta.translation_lang, v, "{}: meta.translation_lang", case.id);
            }
            if let Some(ref v) = em.error {
                assert_eq!(&meta.error, v, "{}: meta.error", case.id);
            }
            if let Some(ref sub) = em.error_contains {
                assert!(
                    meta.error.contains(sub),
                    "{}: expected error containing {:?}, got {:?}",
                    case.id,
                    sub,
                    meta.error
                );
            }
            if let Some(ref want_agents) = em.agents {
                assert_eq!(&meta.agents, want_agents, "{}: meta.agents", case.id);
            }

            assert_eq!(lines.len(), case.expected_lines.len(), "{}: line count", case.id);
            for (actual, exp) in lines.iter().zip(&case.expected_lines) {
                assert_eq!(actual.text, exp.text, "{}: text", case.id);
                assert_eq!(actual.start_time_ms, exp.start_time_ms, "{}: startTimeMs", case.id);
                assert_eq!(actual.end_time_ms, exp.end_time_ms, "{}: endTimeMs", case.id);
                assert_eq!(actual.is_background, exp.is_background, "{}: isBackground", case.id);
                if let Some(ref tr) = exp.translation {
                    assert_eq!(
                        actual.translation.as_deref().unwrap_or(""),
                        tr.as_str(),
                        "{}: translation",
                        case.id
                    );
                }
                if let Some(ref ro) = exp.transliteration {
                    assert_eq!(
                        actual.transliteration.as_deref().unwrap_or(""),
                        ro.as_str(),
                        "{}: transliteration",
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
                        assert_eq!(aw.text, ew.text, "{}: word.text", case.id);
                        assert_eq!(aw.start_time_ms, ew.start_time_ms, "{}: word.start", case.id);
                        assert_eq!(aw.end_time_ms, ew.end_time_ms, "{}: word.end", case.id);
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
