//! Pluggable lyric provider pipeline matching `core/providers/` and `core/lyrics.py`.

pub mod amll;
pub mod better_lyrics;
pub mod binilyrics;
pub mod cache;
pub mod lrclib;
pub mod netease;
pub mod resolver;
pub mod spicy;
pub mod unison;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::lyrics::LyricLine;
use crate::providers::cache::LyricsCache;

pub const APP_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const MAX_RETRY_AFTER_S: f64 = 300.0;
pub const DEFAULT_RETRY_AFTER_S: f64 = 30.0;

pub const DEFAULT_PROVIDER_ORDER: &[&str] = &[
    "spicy",
    "binilyrics",
    "better_lyrics",
    "unison",
    "better_lyrics_portato",
    "amll",
    "netease_yrc",
    "qq_qrc",
    "lrclib",
];

#[derive(Debug, Clone)]
pub struct TrackQuery {
    pub title: String,
    pub artist: String,
    pub clean_title: String,
    pub primary_artist: String,
    pub album: Option<String>,
    pub duration_ms: Option<f64>,
    pub spotify_track_id: Option<String>,
    pub isrc: Option<String>,
    pub cache_key: String,
}

#[derive(Debug, Clone)]
pub struct LyricResult {
    pub lines: Vec<LyricLine>,
    pub source: String,
    pub provider_id: String,
    pub timing: String,
    pub syllables: usize,
    pub attribution: Value,
    pub track_id: Option<String>,
    pub extra_diag: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProviderPrefs {
    pub order: Vec<String>,
    pub enabled: BTreeMap<String, bool>,
    pub preferred: String,
}

impl Default for ProviderPrefs {
    fn default() -> Self {
        let mut enabled = BTreeMap::new();
        for &pid in DEFAULT_PROVIDER_ORDER {
            enabled.insert(pid.to_string(), pid != "qq_qrc");
        }
        Self {
            order: DEFAULT_PROVIDER_ORDER.iter().map(|s| s.to_string()).collect(),
            enabled,
            preferred: String::new(),
        }
    }
}

impl ProviderPrefs {
    pub fn normalize(raw: &Value) -> Self {
        let mut prefs = Self::default();
        let valid: HashSet<&str> = DEFAULT_PROVIDER_ORDER.iter().copied().collect();

        if let Some(arr) = raw.get("order").and_then(|v| v.as_array()) {
            let mut order = Vec::new();
            let mut seen = HashSet::new();
            for item in arr {
                if let Some(id) = item.as_str() {
                    if valid.contains(id) && seen.insert(id.to_string()) {
                        order.push(id.to_string());
                    }
                }
            }
            for &pid in DEFAULT_PROVIDER_ORDER {
                if seen.insert(pid.to_string()) {
                    order.push(pid.to_string());
                }
            }
            prefs.order = order;
        }
        if let Some(map) = raw.get("enabled").and_then(|v| v.as_object()) {
            for (k, v) in map {
                if valid.contains(k.as_str()) {
                    if let Some(b) = v.as_bool() {
                        prefs.enabled.insert(k.clone(), b);
                    }
                }
            }
        }
        if let Some(pref) = raw.get("preferred").and_then(|v| v.as_str()) {
            prefs.preferred = if valid.contains(pref) {
                pref.to_string()
            } else {
                String::new()
            };
        }
        prefs
    }

    pub fn effective_order(&self) -> Vec<String> {
        let mut out = Vec::with_capacity(self.order.len());
        if !self.preferred.is_empty() && self.order.contains(&self.preferred) {
            out.push(self.preferred.clone());
        }
        for id in &self.order {
            if !out.contains(id) {
                out.push(id.clone());
            }
        }
        out
    }

    pub fn is_enabled(&self, id: &str) -> bool {
        *self.enabled.get(id).unwrap_or(&false)
    }
}

#[derive(Debug, Clone, Default)]
pub struct HttpResponse {
    pub status: u16,
    pub headers: HashMap<String, String>,
    pub body_text: String,
}

impl HttpResponse {
    pub fn header(&self, name: &str) -> Option<&str> {
        let want = name.to_ascii_lowercase();
        self.headers
            .iter()
            .find(|(k, _)| k.to_ascii_lowercase() == want)
            .map(|(_, v)| v.as_str())
    }

    pub fn json(&self) -> Option<Value> {
        serde_json::from_str(&self.body_text).ok()
    }
}

pub fn parse_retry_after(resp: &HttpResponse, default_s: f64) -> f64 {
    if let Some(raw) = resp.header("Retry-After") {
        if let Ok(secs) = raw.trim().parse::<f64>() {
            if secs.is_finite() && secs > 0.0 {
                return secs.min(MAX_RETRY_AFTER_S);
            }
        }
    }
    default_s
}

#[derive(Debug, Clone)]
pub struct ProviderCooldown {
    until: Option<Instant>,
    default_s: f64,
}

impl ProviderCooldown {
    pub fn new(default_s: f64) -> Self {
        Self {
            until: None,
            default_s,
        }
    }

    pub fn active(&self) -> bool {
        self.until.map(|u| Instant::now() < u).unwrap_or(false)
    }

    pub fn trip(&mut self, seconds: f64) {
        let dur = seconds.clamp(0.0, MAX_RETRY_AFTER_S);
        if dur <= 0.0 {
            return;
        }
        let target = Instant::now() + Duration::from_secs_f64(dur);
        self.until = Some(match self.until {
            Some(existing) if existing > target => existing,
            _ => target,
        });
    }

    pub fn trip_from_response(&mut self, resp: &HttpResponse) {
        let secs = parse_retry_after(resp, self.default_s);
        self.trip(secs);
    }
}

pub fn is_html_response(resp: &HttpResponse) -> bool {
    if let Some(ctype) = resp.header("Content-Type") {
        let low = ctype.to_ascii_lowercase();
        if low.contains("text/html") || low.contains("application/xhtml") {
            return true;
        }
    }
    let head = resp.body_text.trim_start();
    let prefix = head
        .chars()
        .take(64)
        .collect::<String>()
        .to_ascii_lowercase();
    prefix.starts_with("<!doctype html") || prefix.starts_with("<html")
}

pub fn lines_look_corrupt(lines: &[LyricLine]) -> bool {
    let mut seen: HashMap<(i64, String), usize> = HashMap::new();
    for line in lines {
        if line.is_background {
            continue;
        }
        let text = line.text.trim().to_lowercase();
        if text.chars().count() < 2 || !line.start_time_ms.is_finite() || line.start_time_ms <= 0.0 {
            continue;
        }
        let key = (line.start_time_ms.round() as i64, text);
        let c = seen.entry(key).or_insert(0);
        *c += 1;
        if *c >= 3 {
            return true;
        }
    }
    false
}

pub fn user_agent() -> String {
    format!("PaprikaLyrics/{APP_VERSION}")
}

#[derive(Clone)]
pub struct ProviderPipeline {
    client: reqwest::Client,
    cooldowns: Arc<Mutex<HashMap<String, ProviderCooldown>>>,
    amll_cache: amll::AmllIndexCache,
    resolver: resolver::SpotifyResolver,
}

impl ProviderPipeline {
    pub fn new(amll_dir: std::path::PathBuf) -> Self {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(4))
            .user_agent(user_agent())
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            client,
            cooldowns: Arc::new(Mutex::new(HashMap::new())),
            amll_cache: amll::AmllIndexCache::new(amll_dir),
            resolver: resolver::SpotifyResolver::new(),
        }
    }

    fn is_in_cooldown(&self, id: &str) -> bool {
        let guard = self.cooldowns.lock().unwrap();
        guard.get(id).map(|c| c.active()).unwrap_or(false)
    }

    fn apply_cooldown(&self, id: &str, cd: ProviderCooldown) {
        if cd.active() {
            let mut guard = self.cooldowns.lock().unwrap();
            guard.insert(id.to_string(), cd);
        }
    }

    /// Runs enabled providers concurrently via `tokio::task::JoinSet` (preferring
    /// the highest-priority hit in `prefs.effective_order()`), aborting remaining
    /// lower-priority tasks as soon as all higher-priority providers have finished.
    pub async fn fetch(
        &self,
        query: TrackQuery,
        prefs: ProviderPrefs,
        spicy_api_key: String,
        cached_unison: Option<Value>,
        locked_source: Option<String>,
        lyrics_cache: Arc<Mutex<LyricsCache>>,
    ) -> (Option<LyricResult>, Vec<String>) {
        let mut chain = Vec::new();
        let order = if let Some(ref lock) = locked_source {
            vec![lock.clone()]
        } else {
            prefs.effective_order()
        };

        let mut active: Vec<String> = Vec::new();
        for id in order {
            if locked_source.is_none() && !prefs.is_enabled(&id) {
                chain.push(format!("{id}:disabled"));
                continue;
            }
            if id == "spicy" && spicy_api_key.trim().is_empty() {
                chain.push("spicy:no-key".to_string());
                continue;
            }
            if id == "qq_qrc" {
                chain.push("qq_qrc:disabled".to_string());
                continue;
            }
            if self.is_in_cooldown(&id) {
                chain.push(format!("{id}:cooldown"));
                continue;
            }
            active.push(id);
        }

        if active.is_empty() {
            return (None, chain);
        }

        let spicy_needs_resolve =
            active.iter().any(|id| id == "spicy") && spicy_api_key.trim().starts_with("sl_pk_");
        let cached_tid = if query.spotify_track_id.is_some() {
            query.spotify_track_id.clone()
        } else {
            let tk = resolver::spotify_track_cache_key(
                &query.clean_title,
                &query.primary_artist,
                query.album.as_deref(),
            );
            lyrics_cache.lock().ok().and_then(|mut c| c.get_track(&tk))
        };
        let shared_tid: Arc<tokio::sync::OnceCell<Option<String>>> =
            Arc::new(tokio::sync::OnceCell::new());
        if let Some(tid) = cached_tid {
            let _ = shared_tid.set(Some(tid));
        }

        // Fan out enabled providers concurrently with JoinSet and pick the best
        // hit according to the user's priority order. Keyless providers start
        // immediately; Spotify Track ID resolution runs lazily inside Spicy/AMLL
        // via `shared_tid` without blocking the rest of the JoinSet.
        let mut set: tokio::task::JoinSet<(usize, String, Option<LyricResult>, Option<ProviderCooldown>)> =
            tokio::task::JoinSet::new();

        for (idx, id) in active.iter().enumerate() {
            let pid = id.clone();
            let client = self.client.clone();
            let mut q = query.clone();
            let api_key = spicy_api_key.clone();
            let unison_cache = cached_unison.clone();
            let amll_cache = self.amll_cache.clone();
            let resolver = self.resolver.clone();
            let tid_cell = shared_tid.clone();
            let lcache = lyrics_cache.clone();

            set.spawn(async move {
                let mut cd = ProviderCooldown::new(DEFAULT_RETRY_AFTER_S);
                if matches!(pid.as_str(), "spicy" | "amll") && q.spotify_track_id.is_none() {
                    if let Some(existing) = tid_cell.get() {
                        q.spotify_track_id = existing.clone();
                    } else if pid == "spicy" || spicy_needs_resolve {
                        let resolved = tid_cell
                            .get_or_init(|| async {
                                let found = resolver
                                    .resolve_track_id(
                                        &client,
                                        &q.clean_title,
                                        &q.primary_artist,
                                        q.album.as_deref(),
                                        q.duration_ms,
                                    )
                                    .await;
                                if let Some(ref tid) = found {
                                    let tk = resolver::spotify_track_cache_key(
                                        &q.clean_title,
                                        &q.primary_artist,
                                        q.album.as_deref(),
                                    );
                                    if let Ok(mut guard) = lcache.lock() {
                                        guard.set_track(&tk, tid);
                                    }
                                    let lcache_bg = lcache.clone();
                                    tokio::task::spawn_blocking(move || {
                                        if let Ok(mut guard) = lcache_bg.lock() {
                                            let _ = guard.flush();
                                        }
                                    });
                                }
                                found
                            })
                            .await;
                        q.spotify_track_id = resolved.clone();
                    }
                }

                let res = match pid.as_str() {
                    "spicy" => spicy::fetch_http(&client, &q, &api_key, &mut cd).await,
                    "binilyrics" => binilyrics::fetch_http(&client, &q, &mut cd).await,
                    "better_lyrics" => better_lyrics::fetch_ttml_http(&client, &q, &mut cd).await,
                    "unison" => unison::fetch_http(&client, &q, unison_cache.as_ref(), &mut cd).await,
                    "better_lyrics_portato" => {
                        better_lyrics::fetch_portato_http(&client, &q, &mut cd).await
                    }
                    "amll" => amll::fetch_http(&client, &q, &amll_cache, &mut cd).await,
                    "netease_yrc" => netease::fetch_http(&client, &q, &mut cd).await,
                    "lrclib" => lrclib::fetch_http(&client, &q).await,
                    _ => None,
                };
                let cd_opt = if cd.active() { Some(cd) } else { None };
                (idx, pid, res, cd_opt)
            });
        }

        let mut completed = vec![false; active.len()];
        let mut results: HashMap<usize, LyricResult> = HashMap::new();
        let mut best_idx: Option<usize> = None;

        while let Some(joined) = set.join_next().await {
            if let Ok((idx, pid, res_opt, cd_opt)) = joined {
                completed[idx] = true;
                if let Some(cd) = cd_opt {
                    self.apply_cooldown(&pid, cd);
                }
                if let Some(r) = res_opt {
                    chain.push(format!("{pid}:hit"));
                    results.insert(idx, r);
                    best_idx = Some(match best_idx {
                        Some(b) => b.min(idx),
                        None => idx,
                    });
                } else {
                    chain.push(format!("{pid}:miss"));
                }
                if let Some(b) = best_idx {
                    if completed[..b].iter().all(|&done| done) {
                        set.abort_all();
                        break;
                    }
                }
            }
        }

        if let Some(b) = best_idx {
            if let Some(hit) = results.remove(&b) {
                if !query.cache_key.is_empty() {
                    let updated = if let Ok(mut guard) = lyrics_cache.lock() {
                        let entry = json!({
                            "lines": hit.lines,
                            "source": hit.source,
                            "provider_id": hit.provider_id,
                            "timing": hit.timing,
                            "syllables": hit.syllables,
                            "attribution": hit.attribution,
                            "etag": hit.extra_diag.get("etag").cloned().unwrap_or(Value::Null),
                        });
                        guard.set_lyrics(&query.cache_key, entry);
                        true
                    } else {
                        false
                    };
                    if updated {
                        let lcache_bg = lyrics_cache.clone();
                        tokio::task::spawn_blocking(move || {
                            if let Ok(mut guard) = lcache_bg.lock() {
                                let _ = guard.flush();
                            }
                        });
                    }
                }
                return (Some(hit), chain);
            }
        }

        (None, chain)
    }
}

pub const DEFAULT_MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024; // 2 MiB

fn append_capped(buf: &mut Vec<u8>, chunk: &[u8], max_bytes: usize) -> bool {
    if buf.len().saturating_add(chunk.len()) > max_bytes {
        return false;
    }
    buf.extend_from_slice(chunk);
    true
}

pub async fn reqwest_to_http_resp_limited(
    mut res: reqwest::Response,
    max_bytes: usize,
) -> Option<HttpResponse> {
    if let Some(len) = res.content_length() {
        if len > max_bytes as u64 {
            return None;
        }
    }
    let status = res.status().as_u16();
    let mut headers = HashMap::new();
    for (k, v) in res.headers().iter() {
        if let Ok(vs) = v.to_str() {
            headers.insert(k.as_str().to_string(), vs.to_string());
        }
    }
    let mut buf = Vec::new();
    while let Ok(Some(chunk)) = res.chunk().await {
        if !append_capped(&mut buf, &chunk, max_bytes) {
            return None;
        }
    }
    let body_text = String::from_utf8_lossy(&buf).into_owned();
    Some(HttpResponse {
        status,
        headers,
        body_text,
    })
}

pub async fn reqwest_to_http_resp(res: reqwest::Response) -> Option<HttpResponse> {
    reqwest_to_http_resp_limited(res, DEFAULT_MAX_RESPONSE_BYTES).await
}

pub fn available_sources_meta() -> Value {
    json!([
        { "id": "spicy", "label": "Spicy Lyrics", "detail": "Syllable sync · requires sl_pk_ key", "requires_key": true },
        { "id": "binilyrics", "label": "BiniLyrics", "detail": "Syllable sync · keyless LyricsPlus / ISRC lookup", "requires_key": false },
        { "id": "better_lyrics", "label": "Better Lyrics", "detail": "Syllable sync · keyless cached TTML", "requires_key": false },
        { "id": "unison", "label": "Unison", "detail": "Syllable sync · keyless community TTML / LRC", "requires_key": false },
        { "id": "better_lyrics_portato", "label": "Better Lyrics Portato", "detail": "Syllable sync · keyless cached QQ QRC", "requires_key": false },
        { "id": "amll", "label": "AMLL TTML DB", "detail": "Syllable sync · keyless CC0 TTML CDN", "requires_key": false },
        { "id": "netease_yrc", "label": "NetEase (YRC)", "detail": "Syllable sync · best-effort YRC", "requires_key": false },
        { "id": "qq_qrc", "label": "QQ Music (QRC)", "detail": "Plaintext QRC hook (live scraping disabled)", "requires_key": false },
        { "id": "lrclib", "label": "LRCLIB", "detail": "Line sync · keyless fallback", "requires_key": false }
    ])
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Deserialize)]
    struct FixtureFile {
        version: u32,
        cases: Vec<ProviderCase>,
    }

    #[derive(Deserialize)]
    struct HttpSpec {
        status: u16,
        #[serde(default)]
        headers: HashMap<String, String>,
        body_json: Option<Value>,
        #[serde(default)]
        body_text: String,
    }

    impl HttpSpec {
        fn to_resp(&self) -> HttpResponse {
            let body_text = match &self.body_json {
                Some(v) => serde_json::to_string(v).unwrap_or_default(),
                None => self.body_text.clone(),
            };
            HttpResponse {
                status: self.status,
                headers: self.headers.clone(),
                body_text,
            }
        }
    }

    #[derive(Deserialize)]
    struct QuerySpec {
        title: String,
        artist: String,
        #[serde(default)]
        album: String,
        duration_ms: Option<f64>,
        isrc: Option<String>,
        spotify_track_id: Option<String>,
    }

    #[derive(Deserialize)]
    struct ProviderCase {
        id: String,
        provider: String,
        query: Option<QuerySpec>,
        http: Option<HttpSpec>,
        http_post: Option<HttpSpec>,
        body_json: Option<Value>,
        cached_entry: Option<Value>,
        expected: Value,
    }

    fn make_query(q: Option<&QuerySpec>) -> TrackQuery {
        match q {
            Some(qs) => TrackQuery {
                title: qs.title.clone(),
                artist: qs.artist.clone(),
                clean_title: qs.title.clone(),
                primary_artist: qs.artist.clone(),
                album: if qs.album.is_empty() {
                    None
                } else {
                    Some(qs.album.clone())
                },
                duration_ms: qs.duration_ms,
                spotify_track_id: qs.spotify_track_id.clone(),
                isrc: qs.isrc.clone(),
                cache_key: String::new(),
            },
            None => TrackQuery {
                title: String::new(),
                artist: String::new(),
                clean_title: String::new(),
                primary_artist: String::new(),
                album: None,
                duration_ms: None,
                spotify_track_id: None,
                isrc: None,
                cache_key: String::new(),
            },
        }
    }

    #[test]
    fn parity_provider_cases_json() {
        let raw = include_str!("../../../tests/fixtures/parity/provider_cases.json");
        let fixture: FixtureFile = serde_json::from_str(raw).expect("valid provider_cases.json");
        assert_eq!(fixture.version, 1);
        assert_eq!(fixture.cases.len(), 10, "expected all 10 provider cases");

        for case in &fixture.cases {
            let exp = &case.expected;
            let q = make_query(case.query.as_ref());

            if case.provider == "spicy_body" {
                let body = case.body_json.as_ref().expect("body_json");
                let (lines, syls) = crate::lyrics::parser::parse_spicy_body(body);
                assert_eq!(syls, exp["syllables"].as_u64().unwrap() as usize, "{}", case.id);
                let texts: Vec<&str> = lines.iter().map(|l| l.text.as_str()).collect();
                let want_texts: Vec<&str> = exp["line_texts"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|v| v.as_str().unwrap())
                    .collect();
                assert_eq!(texts, want_texts, "{}: line_texts", case.id);
                let bgs: Vec<bool> = lines.iter().map(|l| l.is_background).collect();
                let want_bgs: Vec<bool> = exp["bg_flags"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|v| v.as_bool().unwrap())
                    .collect();
                assert_eq!(bgs, want_bgs, "{}: bg_flags", case.id);
                let w0: Vec<&str> = lines[0].words.iter().map(|w| w.text.as_str()).collect();
                let want_w0: Vec<&str> = exp["words_first_line"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|v| v.as_str().unwrap())
                    .collect();
                assert_eq!(w0, want_w0, "{}: words_first_line", case.id);
                assert_eq!(lines[0].start_time_ms, exp["first_start_ms"].as_f64().unwrap());
                continue;
            }

            if case.provider == "lrclib_parse" {
                let lrc = case.body_json.as_ref().unwrap()["syncedLyrics"].as_str().unwrap();
                let lines = crate::lyrics::parser::parse_lrc(lrc);
                let texts: Vec<&str> = lines.iter().map(|l| l.text.as_str()).collect();
                let want_texts: Vec<&str> = exp["line_texts"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|v| v.as_str().unwrap())
                    .collect();
                assert_eq!(texts, want_texts, "{}: line_texts", case.id);
                assert_eq!(lines[0].start_time_ms, exp["first_start_ms"].as_f64().unwrap());
                continue;
            }

            let mut cd = ProviderCooldown::new(30.0);
            let res = match case.provider.as_str() {
                "unison" => {
                    let resp = case.http.as_ref().unwrap().to_resp();
                    if let Some(inm) = exp.get("expect_if_none_match").and_then(|v| v.as_str()) {
                        let sent = unison::build_if_none_match(case.cached_entry.as_ref());
                        assert_eq!(sent.as_deref(), Some(inm), "{}: If-None-Match", case.id);
                    }
                    unison::parse_response(&resp, &q, case.cached_entry.as_ref(), &mut cd)
                }
                "netease_yrc" => {
                    let post_resp = case.http_post.as_ref().unwrap().to_resp();
                    match netease::parse_search_response(&post_resp, &q, &mut cd) {
                        Some(_song_id) => {
                            let resp = case.http.as_ref().unwrap().to_resp();
                            netease::parse_lyric_response(&resp, &q, &mut cd)
                        }
                        None => None,
                    }
                }
                "binilyrics" => {
                    let resp = case.http.as_ref().unwrap().to_resp();
                    binilyrics::parse_response(&resp, &q, &mut cd)
                }
                "better_lyrics" => {
                    let resp = case.http.as_ref().unwrap().to_resp();
                    better_lyrics::parse_ttml_response(&resp, &q, &mut cd)
                }
                "better_lyrics_portato" => {
                    let resp = case.http.as_ref().unwrap().to_resp();
                    better_lyrics::parse_portato_response(&resp, &q, &mut cd)
                }
                other => panic!("unknown provider fixture: {other}"),
            };

            if !exp["hit"].as_bool().unwrap() {
                assert!(res.is_none(), "{}: expected miss", case.id);
                if let Some(want_cd) = exp.get("cooldown").and_then(|v| v.as_bool()) {
                    assert_eq!(cd.active(), want_cd, "{}: cooldown", case.id);
                }
                continue;
            }

            let hit = res.unwrap_or_else(|| panic!("{}: expected hit", case.id));
            if let Some(s) = exp.get("source").and_then(|v| v.as_str()) {
                assert_eq!(hit.source, s, "{}: source", case.id);
            }
            if let Some(pid) = exp.get("provider_id").and_then(|v| v.as_str()) {
                assert_eq!(hit.provider_id, pid, "{}: provider_id", case.id);
            }
            if let Some(t) = exp.get("timing").and_then(|v| v.as_str()) {
                assert_eq!(hit.timing, t, "{}: timing", case.id);
            }
            if let Some(syl) = exp.get("syllables").and_then(|v| v.as_u64()) {
                assert_eq!(hit.syllables, syl as usize, "{}: syllables", case.id);
            }
            if let Some(etag) = exp.get("etag").and_then(|v| v.as_str()) {
                assert_eq!(hit.extra_diag["etag"].as_str(), Some(etag), "{}: etag", case.id);
            }
            if let Some(lt) = exp.get("line_texts").and_then(|v| v.as_array()) {
                let got: Vec<&str> = hit.lines.iter().map(|l| l.text.as_str()).collect();
                let want: Vec<&str> = lt.iter().map(|v| v.as_str().unwrap()).collect();
                assert_eq!(got, want, "{}: line_texts", case.id);
            }
            if let Some(w0) = exp.get("words_first_line").and_then(|v| v.as_array()) {
                let got: Vec<&str> = hit.lines[0].words.iter().map(|w| w.text.as_str()).collect();
                let want: Vec<&str> = w0.iter().map(|v| v.as_str().unwrap()).collect();
                assert_eq!(got, want, "{}: words_first_line", case.id);
            }
            if let Some(attr) = exp.get("attribution").and_then(|v| v.as_object()) {
                for (k, v) in attr {
                    assert_eq!(&hit.attribution[k], v, "{}: attribution[{k}]", case.id);
                }
            }
        }
    }

    #[test]
    fn append_capped_rejects_oversized_payloads() {
        let mut buf = Vec::new();
        assert!(append_capped(&mut buf, b"hello", 10));
        assert!(append_capped(&mut buf, b"world", 10));
        assert!(!append_capped(&mut buf, b"!", 10));
        assert_eq!(buf, b"helloworld");
    }
}
