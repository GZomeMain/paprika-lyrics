"""Non-blocking GitHub Releases update checker with semantic version comparison."""

from __future__ import annotations

import re
from typing import Any

import requests

from config import APP_VERSION

LATEST_RELEASE_API_URL = "https://api.github.com/repos/GZomeMain/paprika-lyrics/releases/latest"
RELEASES_PAGE_URL = "https://github.com/GZomeMain/paprika-lyrics/releases"

_SEMVER_RE = re.compile(
    r"^[vV]?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$"
)


def parse_semver(tag: str | None) -> tuple[int, int, int, tuple] | None:
    """Parse a semantic version string into a comparable tuple.

    Final releases sort higher than prereleases of the same core version:
        (0, 4, 0, (1,)) > (0, 4, 0, (0, 'rc', 1))
    Returns None if the tag is malformed.
    """
    if not isinstance(tag, str):
        return None
    match = _SEMVER_RE.match(tag.strip())
    if not match:
        return None
    major, minor, patch = (int(match.group(1)), int(match.group(2)), int(match.group(3)))
    prerelease = match.group(4)
    if not prerelease:
        return (major, minor, patch, (1,))
    parts: list[tuple[int, Any]] = []
    for token in prerelease.split("."):
        if token.isdigit():
            parts.append((0, int(token)))
        else:
            parts.append((1, token.lower()))
    return (major, minor, patch, (0, tuple(parts)))


def is_newer_version(latest_tag: str | None, current_version: str | None) -> bool:
    """Return True if latest_tag represents a strictly newer semver than current_version."""
    latest = parse_semver(latest_tag)
    current = parse_semver(current_version)
    if latest is None or current is None:
        return False
    return latest > current


def _base_result(current_version: str, status: str) -> dict[str, Any]:
    return {
        "status": status,
        "current_version": current_version,
        "latest_version": None,
        "update_available": False,
        "release_url": RELEASES_PAGE_URL,
    }


def check_for_updates(
    current_version: str = APP_VERSION,
    timeout: float = 5.0,
    http_get=None,
) -> dict[str, Any]:
    """Query GitHub Releases for the latest version.

    Fails silently on network, timeout, HTTP, or payload errors so startup and
    offline usage are never disrupted.
    """
    getter = requests.get if http_get is None else http_get
    headers = {
        "Accept": "application/vnd.github+json",
        "User-Agent": f"PaprikaLyrics/{current_version}",
    }
    try:
        response = getter(LATEST_RELEASE_API_URL, headers=headers, timeout=timeout)
    except (requests.RequestException, OSError):
        return _base_result(current_version, "offline")
    except Exception:
        return _base_result(current_version, "error")

    status_code = getattr(response, "status_code", 0)
    if status_code != 200:
        return _base_result(current_version, "offline" if status_code == 0 else "error")

    try:
        data = response.json()
    except Exception:
        return _base_result(current_version, "error")

    if not isinstance(data, dict):
        return _base_result(current_version, "error")

    tag_name = data.get("tag_name")
    if not isinstance(tag_name, str) or parse_semver(tag_name) is None:
        return _base_result(current_version, "error")

    html_url = data.get("html_url")
    release_url = html_url if isinstance(html_url, str) and html_url.startswith("https://") else RELEASES_PAGE_URL
    latest_clean = tag_name.strip().lstrip("vV")
    update_available = is_newer_version(tag_name, current_version)
    return {
        "status": "update_available" if update_available else "up_to_date",
        "current_version": current_version,
        "latest_version": latest_clean,
        "update_available": update_available,
        "release_url": release_url,
    }
