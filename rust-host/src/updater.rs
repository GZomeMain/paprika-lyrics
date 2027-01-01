//! GitHub Releases auto-updater matching `core/updater.py`.

use std::time::Duration;

use semver::Version;
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const LATEST_RELEASE_API_URL: &str =
    "https://api.github.com/repos/GZomeMain/paprika-lyrics/releases/latest";
pub const RELEASES_PAGE_URL: &str = "https://github.com/GZomeMain/paprika-lyrics/releases";
const ALLOWED_RELEASE_URL_PREFIX: &str = "https://github.com/GZomeMain/paprika-lyrics/";
const MAX_UPDATE_RESPONSE_BYTES: usize = 256 * 1024; // 256 KiB

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct UpdateStatus {
    pub status: String,
    pub current_version: String,
    pub latest_version: Option<String>,
    pub update_available: bool,
    pub release_url: String,
}

impl UpdateStatus {
    pub fn idle(current_version: &str) -> Self {
        Self {
            status: "idle".to_string(),
            current_version: current_version.to_string(),
            latest_version: None,
            update_available: false,
            release_url: RELEASES_PAGE_URL.to_string(),
        }
    }

    pub fn base(current_version: &str, status: &str) -> Self {
        Self {
            status: status.to_string(),
            current_version: current_version.to_string(),
            latest_version: None,
            update_available: false,
            release_url: RELEASES_PAGE_URL.to_string(),
        }
    }
}

pub fn parse_semver_tag(tag: &str) -> Option<Version> {
    let trimmed = tag.trim();
    let stripped = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    Version::parse(stripped).ok()
}

pub fn is_newer_version(latest_tag: &str, current_version: &str) -> bool {
    match (parse_semver_tag(latest_tag), parse_semver_tag(current_version)) {
        (Some(latest), Some(current)) => latest > current,
        _ => false,
    }
}

pub fn parse_release_json(current_version: &str, body: &Value) -> UpdateStatus {
    let Some(tag_name) = body.get("tag_name").and_then(|v| v.as_str()) else {
        return UpdateStatus::base(current_version, "error");
    };
    let Some(latest_ver) = parse_semver_tag(tag_name) else {
        return UpdateStatus::base(current_version, "error");
    };
    let release_url = body
        .get("html_url")
        .and_then(|v| v.as_str())
        .filter(|u| u.starts_with(ALLOWED_RELEASE_URL_PREFIX))
        .unwrap_or(RELEASES_PAGE_URL)
        .to_string();
    let update_available = is_newer_version(tag_name, current_version);
    UpdateStatus {
        status: if update_available {
            "update_available"
        } else {
            "up_to_date"
        }
        .to_string(),
        current_version: current_version.to_string(),
        latest_version: Some(latest_ver.to_string()),
        update_available,
        release_url,
    }
}

pub async fn check_for_updates(current_version: &str) -> UpdateStatus {
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .user_agent(format!("PaprikaLyrics/{current_version}"))
        .build()
    {
        Ok(c) => c,
        Err(_) => return UpdateStatus::base(current_version, "error"),
    };
    let res = match client
        .get(LATEST_RELEASE_API_URL)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
    {
        Ok(r) => r,
        Err(_) => return UpdateStatus::base(current_version, "offline"),
    };
    if !res.status().is_success() {
        return UpdateStatus::base(current_version, "error");
    }
    let Some(resp) =
        crate::providers::reqwest_to_http_resp_limited(res, MAX_UPDATE_RESPONSE_BYTES).await
    else {
        return UpdateStatus::base(current_version, "error");
    };
    let Some(body) = resp.json() else {
        return UpdateStatus::base(current_version, "error");
    };
    parse_release_json(current_version, &body)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn semver_comparison_and_prerelease() {
        assert!(is_newer_version("v0.4.0", "0.3.9"));
        assert!(is_newer_version("0.4.0", "0.4.0-rc.1"));
        assert!(!is_newer_version("v0.4.0-beta.1", "0.4.0"));
        assert!(!is_newer_version("invalid", "0.4.0"));
    }

    #[test]
    fn parse_release_payload() {
        let body = json!({
            "tag_name": "v1.2.3",
            "html_url": "https://github.com/GZomeMain/paprika-lyrics/releases/tag/v1.2.3"
        });
        let st = parse_release_json("1.0.0", &body);
        assert!(st.update_available);
        assert_eq!(st.status, "update_available");
        assert_eq!(st.latest_version.as_deref(), Some("1.2.3"));

        let up_to_date = parse_release_json("1.2.3", &body);
        assert!(!up_to_date.update_available);
        assert_eq!(up_to_date.status, "up_to_date");

        let evil = json!({
            "tag_name": "v1.2.3",
            "html_url": "https://evil.example/fake-release"
        });
        let safe = parse_release_json("1.0.0", &evil);
        assert_eq!(safe.release_url, RELEASES_PAGE_URL);
    }
}
