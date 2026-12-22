"""Generate Winget 1.6.0 manifest YAML files for GZomeMain.PaprikaLyrics."""

from __future__ import annotations

import argparse
import hashlib
from pathlib import Path

PACKAGE_ID = "GZomeMain.PaprikaLyrics"
PUBLISHER = "GZomeMain"
PACKAGE_NAME = "Paprika Lyrics"
REPO_URL = "https://github.com/GZomeMain/paprika-lyrics"


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest().upper()


def render_manifests(version: str, installer_url: str, installer_sha256: str) -> dict[str, str]:
    clean_ver = version.strip().lstrip("vV")
    sha = installer_sha256.strip().upper()
    version_yaml = f"""# yaml-language-server: $schema=https://aka.ms/winget-manifest.version.1.6.0.schema.json
PackageIdentifier: {PACKAGE_ID}
PackageVersion: {clean_ver}
DefaultLocale: en-US
ManifestType: version
ManifestVersion: 1.6.0
"""
    installer_yaml = f"""# yaml-language-server: $schema=https://aka.ms/winget-manifest.installer.1.6.0.schema.json
PackageIdentifier: {PACKAGE_ID}
PackageVersion: {clean_ver}
InstallerType: inno
Scope: user
InstallModes:
  - interactive
  - silent
  - silentWithProgress
UpgradeBehavior: install
Installers:
  - Architecture: x64
    InstallerUrl: {installer_url}
    InstallerSha256: {sha}
ManifestType: installer
ManifestVersion: 1.6.0
"""
    locale_yaml = f"""# yaml-language-server: $schema=https://aka.ms/winget-manifest.defaultLocale.1.6.0.schema.json
PackageIdentifier: {PACKAGE_ID}
PackageVersion: {clean_ver}
PackageLocale: en-US
Publisher: {PUBLISHER}
PublisherUrl: {REPO_URL}
PublisherSupportUrl: {REPO_URL}/issues
PackageName: {PACKAGE_NAME}
PackageUrl: {REPO_URL}
License: MIT
LicenseUrl: {REPO_URL}/blob/main/LICENSE
ShortDescription: Floating synced desktop lyrics overlay for Windows.
ReleaseNotesUrl: {REPO_URL}/releases/tag/v{clean_ver}
Tags:
  - lyrics
  - music
  - overlay
  - spotify
  - windows
ManifestType: defaultLocale
ManifestVersion: 1.6.0
"""
    return {
        f"{PACKAGE_ID}.yaml": version_yaml,
        f"{PACKAGE_ID}.installer.yaml": installer_yaml,
        f"{PACKAGE_ID}.locale.en-US.yaml": locale_yaml,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Generate Winget manifest files.")
    parser.add_argument("--version", required=True, help="Release version (with or without leading 'v').")
    parser.add_argument("--installer", required=True, type=Path, help="Path to built Inno Setup installer .exe.")
    parser.add_argument("--url", required=True, help="Public download URL for the installer .exe.")
    parser.add_argument("--out", required=True, type=Path, help="Output directory for YAML manifests.")
    args = parser.parse_args(argv)

    sha = sha256_file(args.installer)
    manifests = render_manifests(args.version, args.url, sha)
    args.out.mkdir(parents=True, exist_ok=True)
    for filename, content in manifests.items():
        (args.out / filename).write_text(content, encoding="utf-8", newline="\n")
    print(f"Generated {len(manifests)} Winget manifests in {args.out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
