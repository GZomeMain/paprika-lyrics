//! Lightweight anonymous Spotify Track ID resolver ported from `core/resolver.py`.
//!
//! Fetches a short-lived anonymous token from `open.spotify.com/embed/track/...`
//! (`__NEXT_DATA__`) and queries Spotify's persisted `searchDesktop` endpoint,
//! picking the hit whose duration best matches the playing track.

use std::sync::{Arc, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use regex::Regex;
use serde_json::{json, Value};
use tokio::sync::Mutex;

use crate::providers::{reqwest_to_http_resp, ProviderCooldown, DEFAULT_RETRY_AFTER_S};

pub const SPOTIFY_EMBED_TRACK_URL: &str =
    "https://open.spotify.com/embed/track/4uLU6hMCjMI75M1A2tKUQC";
pub const SPOTIFY_SEARCH_URL: &str = "https://api-partner.spotify.com/pathfinder/v1/query";
pub const SPOTIFY_SEARCH_OPERATION: &str = "searchDesktop";
pub const SPOTIFY_SEARCH_QUERY_HASH: &str =
    "eff59fa0a3d026b88b56fddbcf4bdfa16a186b8175a5c1a358c072e053c2e5b0";
pub const SPOTIFY_SEARCH_LIMIT: usize = 5;
pub const TOKEN_EXPIRY_SKEW_MS: f64 = 60_000.0;
pub const TOKEN_FALLBACK_TTL_MS: f64 = 300_000.0;
pub const DURATION_TOLERANCE_MS: f64 = 5_000.0;

const BROWSER_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

#[derive(Debug, Clone, PartialEq)]
pub struct SearchHit {
    pub id: String,
    pub name: String,
    pub duration_ms: f64,
}

#[derive(Debug, Default)]
struct CachedToken {
    value: String,
    expires_at_ms: f64,
}

#[derive(Clone)]
pub struct SpotifyResolver {
    token: Arc<Mutex<CachedToken>>,
    cooldown: Arc<Mutex<ProviderCooldown>>,
}

impl Default for SpotifyResolver {
    fn default() -> Self {
        Self::new()
    }
}

impl SpotifyResolver {
    pub fn new() -> Self {
        Self {
            token: Arc::new(Mutex::new(CachedToken::default())),
            cooldown: Arc::new(Mutex::new(ProviderCooldown::new(DEFAULT_RETRY_AFTER_S))),
        }
    }

    pub async fn resolve_track_id(
        &self,
        client: &reqwest::Client,
        clean_title: &str,
        primary_artist: &str,
        album: Option<&str>,
        duration_ms: Option<f64>,
    ) -> Option<String> {
        let title = clean_title.trim();
        let artist = primary_artist.trim();
        if title.is_empty() && artist.is_empty() {
            return None;
        }
        if self.cooldown.lock().await.active() {
            return None;
        }

        let mut query = format!("{title} {artist}").trim().to_string();
        if let Some(alb) = album.map(str::trim).filter(|s| !s.is_empty()) {
            query.push(' ');
            query.push_str(alb);
        }

        let mut token = self.get_token(client, false, "").await?;
        let (mut hits, mut status) = self.search_hits(client, &query, &token).await;
        if status == 401 || status == 403 {
            token = self.get_token(client, true, &token).await?;
            (hits, status) = self.search_hits(client, &query, &token).await;
        } else if status == 429 || status == 503 {
            return None;
        }

        if hits.is_empty() {
            let _ = status;
            return None;
        }
        pick_search_hit(&hits, duration_ms)
    }

    async fn get_token(
        &self,
        client: &reqwest::Client,
        force_refresh: bool,
        stale_token: &str,
    ) -> Option<String> {
        let mut guard = self.token.lock().await;
        let now_ms = now_epoch_ms();
        let is_fresh =
            !guard.value.is_empty() && now_ms < guard.expires_at_ms - TOKEN_EXPIRY_SKEW_MS;
        if is_fresh && (!force_refresh || (!stale_token.is_empty() && guard.value != stale_token)) {
            return Some(guard.value.clone());
        }

        let res = client
            .get(SPOTIFY_EMBED_TRACK_URL)
            .header("User-Agent", BROWSER_UA)
            .header("Accept-Language", "en-US,en;q=0.9")
            .timeout(Duration::from_secs(5))
            .send()
            .await
            .ok()?;
        let resp = reqwest_to_http_resp(res).await?;
        if resp.status != 200 {
            if force_refresh && guard.value == stale_token {
                guard.value.clear();
                guard.expires_at_ms = 0.0;
            }
            return None;
        }
        let (value, mut expires_at_ms) = extract_token_from_embed_html(&resp.body_text)?;
        if expires_at_ms <= 0.0 {
            expires_at_ms = now_ms + TOKEN_FALLBACK_TTL_MS;
        }
        guard.value = value.clone();
        guard.expires_at_ms = expires_at_ms;
        Some(value)
    }

    async fn search_hits(
        &self,
        client: &reqwest::Client,
        query: &str,
        token: &str,
    ) -> (Vec<SearchHit>, u16) {
        let variables = json!({
            "searchTerm": query,
            "offset": 0,
            "limit": SPOTIFY_SEARCH_LIMIT,
            "numberOfTopResults": 5,
            "includeAudiobooks": true,
            "includePreReleases": true,
            "includeAlbumPreReleases": false,
            "includeAuthors": false,
            "includeEpisodeContentRatingsV2": false,
        });
        let extensions = json!({
            "persistedQuery": {
                "version": 1,
                "sha256Hash": SPOTIFY_SEARCH_QUERY_HASH,
            }
        });
        let params = [
            ("operationName", SPOTIFY_SEARCH_OPERATION.to_string()),
            ("variables", variables.to_string()),
            ("extensions", extensions.to_string()),
        ];

        let Ok(res) = client
            .get(SPOTIFY_SEARCH_URL)
            .header("User-Agent", BROWSER_UA)
            .header("Accept-Language", "en-US,en;q=0.9")
            .header("Authorization", format!("Bearer {token}"))
            .header("app-platform", "WebPlayer")
            .query(&params)
            .timeout(Duration::from_secs(5))
            .send()
            .await
        else {
            return (Vec::new(), 0);
        };
        let Some(resp) = reqwest_to_http_resp(res).await else {
            return (Vec::new(), 0);
        };
        if resp.status != 200 {
            if resp.status == 429 || resp.status == 503 {
                self.cooldown.lock().await.trip_from_response(&resp);
            }
            return (Vec::new(), resp.status);
        }
        let Some(payload) = resp.json() else {
            return (Vec::new(), 200);
        };
        let mut hits = Vec::new();
        if let Some(tracks_v2) = payload
            .get("data")
            .and_then(|d| d.get("searchV2"))
            .and_then(|s| s.get("tracksV2"))
        {
            collect_search_tracks(tracks_v2, &mut hits);
        }
        (hits, 200)
    }
}

pub fn spotify_track_cache_key(clean_title: &str, primary_artist: &str, album: Option<&str>) -> String {
    let mut key = format!("{}___{}", clean_title.trim(), primary_artist.trim()).to_lowercase();
    if let Some(alb) = album.map(str::trim).filter(|s| !s.is_empty()) {
        key.push_str("___");
        key.push_str(&alb.to_lowercase());
    }
    key
}

fn now_epoch_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

fn is_valid_spotify_id(id: &str) -> bool {
    id.len() == 22 && id.bytes().all(|b| b.is_ascii_alphanumeric())
}

pub fn extract_token_from_embed_html(html: &str) -> Option<(String, f64)> {
    static NEXT_DATA_RE: OnceLock<Regex> = OnceLock::new();
    let re = NEXT_DATA_RE.get_or_init(|| {
        Regex::new(r#"(?s)<script id="__NEXT_DATA__" type="application/json">(.*?)</script>"#)
            .unwrap()
    });
    let json_text = re.captures(html)?.get(1)?.as_str();
    let payload: Value = serde_json::from_str(json_text).ok()?;
    let session = payload
        .get("props")?
        .get("pageProps")?
        .get("state")?
        .get("settings")?
        .get("session")?;
    let token = session.get("accessToken")?.as_str()?.trim().to_string();
    if token.is_empty() {
        return None;
    }
    let expires_at_ms = session
        .get("accessTokenExpirationTimestampMs")
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0);
    Some((token, expires_at_ms))
}

pub fn collect_search_tracks(node: &Value, out: &mut Vec<SearchHit>) {
    match node {
        Value::Object(map) => {
            if let Some(uri) = map.get("uri").and_then(|v| v.as_str()) {
                if let Some(track_id) = uri.strip_prefix("spotify:track:") {
                    if is_valid_spotify_id(track_id) && !out.iter().any(|h| h.id == track_id) {
                        let name = map
                            .get("name")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        let duration_ms = map
                            .get("duration")
                            .and_then(|d| d.get("totalMilliseconds"))
                            .and_then(|v| v.as_f64())
                            .unwrap_or(0.0);
                        out.push(SearchHit {
                            id: track_id.to_string(),
                            name,
                            duration_ms,
                        });
                    }
                }
            }
            for v in map.values() {
                collect_search_tracks(v, out);
            }
        }
        Value::Array(arr) => {
            for v in arr {
                collect_search_tracks(v, out);
            }
        }
        _ => {}
    }
}

pub fn pick_search_hit(hits: &[SearchHit], duration_ms: Option<f64>) -> Option<String> {
    let usable: Vec<&SearchHit> = hits.iter().filter(|h| is_valid_spotify_id(&h.id)).collect();
    if usable.is_empty() {
        return None;
    }
    if let Some(target) = duration_ms.filter(|&d| d > 0.0 && d.is_finite()) {
        if let Some(closest) = usable
            .iter()
            .filter(|h| h.duration_ms > 0.0)
            .min_by(|a, b| {
                (a.duration_ms - target)
                    .abs()
                    .total_cmp(&(b.duration_ms - target).abs())
            })
        {
            if (closest.duration_ms - target).abs() <= DURATION_TOLERANCE_MS {
                return Some(closest.id.clone());
            }
        }
    }
    Some(usable[0].id.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_anonymous_token_from_embed_html() {
        let html = r#"<html><head><script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"state":{"settings":{"session":{"accessToken":"BQD_test_token","accessTokenExpirationTimestampMs":1800000000000}}}}}}</script></head></html>"#;
        let (tok, exp) = extract_token_from_embed_html(html).expect("token");
        assert_eq!(tok, "BQD_test_token");
        assert_eq!(exp, 1_800_000_000_000.0);
        assert!(extract_token_from_embed_html("<html>no script</html>").is_none());
    }

    #[test]
    fn collects_and_picks_hit_by_duration() {
        let payload = json!({
            "items": [
                { "item": { "data": { "uri": "spotify:track:1111111111111111111111", "name": "Song (Album)", "duration": { "totalMilliseconds": 203807 } } } },
                { "item": { "data": { "uri": "spotify:track:2222222222222222222222", "name": "Song (Single)", "duration": { "totalMilliseconds": 203064 } } } },
                { "item": { "data": { "uri": "spotify:track:short", "name": "Bad ID", "duration": { "totalMilliseconds": 203000 } } } }
            ]
        });
        let mut hits = Vec::new();
        collect_search_tracks(&payload, &mut hits);
        assert_eq!(hits.len(), 2);
        assert_eq!(
            pick_search_hit(&hits, Some(203_050.0)).as_deref(),
            Some("2222222222222222222222")
        );
        assert_eq!(
            pick_search_hit(&hits, Some(999_000.0)).as_deref(),
            Some("1111111111111111111111")
        );
        assert_eq!(
            pick_search_hit(&hits, None).as_deref(),
            Some("1111111111111111111111")
        );
    }
}
