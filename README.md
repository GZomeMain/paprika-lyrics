<div align="center">

<img src="assets/icon.png" width="96" alt="Paprika Lyrics Icon">

# Paprika Lyrics

**Studio-accurate, syllable-by-syllable lyrics floating on your Windows desktop.**

Bring an Apple Music-style animated lyrics overlay to whatever your PC is playing. Lightweight, frameless, and powered by Windows' native media session service (GSMTC) — no audio capture, no microphone permissions, and no logins required.

[![CI](https://github.com/GZomeMain/paprika-lyrics/actions/workflows/ci.yml/badge.svg)](https://github.com/GZomeMain/paprika-lyrics/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/GZomeMain/paprika-lyrics?color=purple&label=Release)](https://github.com/GZomeMain/paprika-lyrics/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/GZomeMain/paprika-lyrics/total?color=purple&label=Downloads)](https://github.com/GZomeMain/paprika-lyrics/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Python 3.10+](https://img.shields.io/badge/Python-3.10%20%E2%80%93%203.13-blue.svg)](https://www.python.org/)
[![Platform: Windows](https://img.shields.io/badge/Platform-Windows%2010%2F11-0078D6.svg)](#quick-start)

[**⬇️ Download Latest Release (v0.4.0)**](https://github.com/GZomeMain/paprika-lyrics/releases/latest) · [Features](#-features) · [Supported Players](#-supported-players) · [Quick Start](#-quick-start) · [Controls](#️-controls--shortcuts) · [FAQ](#-faq--troubleshooting)

<br>

https://github.com/user-attachments/assets/daa4370a-36d6-488a-907b-60a2d2e28301

</div>

---

## ✨ Features

- **Syllable-Synced Lyrics** — Word- and syllable-level timing via the Spicy Lyrics API, automatic line-synced fallback via [LRCLIB](https://lrclib.net/), and full support for local `.ttml` files.
- **Universal Windows Media Sync** — Hooks directly into Windows GSMTC to follow Spotify, web browsers, Apple Music, Tidal, VLC, Foobar2000, and SimpMusic without audio recording.
- **Reactive Album Atmosphere** — Offscreen pre-blurred cover art, adaptive accent glows, optional posterization, and GPU-accelerated particle motes.
- **Beat-Driven Motion** — Rhythm and BPM estimation from the lyric timeline drive subtle breathing pulses, bloom, and card tilt.
- **Fluent Desktop Overlay** — Borderless, always-on-top, click-through mode, mini-player mode, custom `.ttf`/`.otf` fonts, and Romanization/translation toggles.
- **Low Overhead & Smart Idle** — Suspends rendering when paused or hidden, caps offscreen canvas memory, and batches IPC updates for smooth 60–144 Hz playback.

<div align="center">
  <br>

https://github.com/user-attachments/assets/966caaf1-7d9f-40b9-8aa6-39bd481f4a17

  <br>
</div>

---

## 🎧 Supported Players

| Player / App | Sync Support | Notes |
| :--- | :--- | :--- |
| **Spotify** (Desktop) | Full Syllable Sync | Reads timeline and track metadata via GSMTC |
| **Web Browsers** (Chrome, Edge, Firefox, Brave) | Full Syllable Sync | Works with YouTube, YouTube Music, SoundCloud, Bandcamp |
| **Apple Music & Tidal** (Windows Apps) | Full Syllable Sync | Native Windows media session support |
| **VLC Media Player** | Full Sync | Native GSMTC *(Lua HTTP polling is a Python-host legacy feature)* |
| **Foobar2000 & Groove** | Full Sync | Seamless GSMTC integration |
| **SimpMusic** | Full Sync | Native GSMTC *(bidirectional bridge & docking are Python-host legacy features)* |

---

## 🚀 Quick Start

### Option A: Prebuilt Windows Binary (Recommended)

Download either package from [**Releases**](https://github.com/GZomeMain/paprika-lyrics/releases/latest):

| Package | Format | Best For |
| :--- | :--- | :--- |
| **`PaprikaLyrics-Setup-windows-x64.exe`** | Inno Setup Installer *(Recommended)* | Easy per-user install, Start Menu shortcut, clean uninstall |
| **`PaprikaLyrics-windows-x64.zip`** | Portable Folder | Instant launch (`paprika-lyrics.exe` + `ui/` + `assets/`), easy access to `fonts/` and `ttml/` |

1. Run `PaprikaLyrics-Setup-windows-x64.exe`, **or** extract `PaprikaLyrics-windows-x64.zip` (keep `paprika-lyrics.exe`, `ui/`, and `assets/` together in the same folder).
2. Launch `Paprika Lyrics` (`paprika-lyrics.exe`) and play music in any supported player.

> [!TIP]
> **Windows SmartScreen:** Because binaries are unsigned, SmartScreen may show *"Windows protected your PC"* on first launch. Click **More info → Run anyway** to proceed.

### Option B: Run from Source

**Requirements:** Windows 10 (1809+) or Windows 11 (64-bit) with Microsoft Edge WebView2 (preinstalled on Windows 11 and modern Windows 10), Node.js 22+ (for building `ui/app.js`), and either stable Rust (for the native host) or Python 3.10–3.13 (parity host).

```bash
git clone https://github.com/GZomeMain/paprika-lyrics.git
cd paprika-lyrics
npm ci
npm run build:ui

# Native Rust host (recommended)
cd rust-host && cargo run --release

# Or legacy Python parity host
pip install -r requirements.txt
python paprika_app.py
```

> [!WARNING]
> **Spicy Lyrics API Notice (Updated 2026-12-07):**
> Syllable-level lyrics from Spicy Lyrics require an approved **publishable key** (`sl_pk_...`) configured in **Settings (<kbd>Ctrl</kbd> + <kbd>,</kbd>) → Lyrics** or `.env` (`SPICY_API_KEY`). Secret keys (`sl_sk_...`) are rejected per [Spicy Lyrics Developer Terms](https://developers.spicylyrics.org/terms).
> Spicy Lyrics is transitioning its App Catalog to invitation-only approved apps and the browser-only Client SDK (`@spicylyrics/client-sdk`); see [Moving to the SDK](https://developers.spicylyrics.org/docs/moving-to-the-sdk) and [developers.spicylyrics.org](https://developers.spicylyrics.org) for status. Without a key, Paprika works out of the box with line-synced LRCLIB lyrics and local `.ttml` files in `ttml/`.

---

## ⌨️ Controls & Shortcuts

| Action | Shortcut / Gesture | Description |
| :--- | :--- | :--- |
| **Nudge Sync Offset** | <kbd>Ctrl</kbd> + <kbd>[</kbd> / <kbd>Ctrl</kbd> + <kbd>]</kbd> | Shift sync by ±50 ms (saved per song) |
| **Reset Sync Offset** | <kbd>Ctrl</kbd> + <kbd>\</kbd> | Reset current song's offset to default |
| **Lyric Zoom** | <kbd>Ctrl</kbd> + <kbd>Scroll</kbd> | Scale lyric font size up or down |
| **Move / Resize** | Drag header or window edges | Reposition or resize the overlay |
| **Settings** | <kbd>Ctrl</kbd> + <kbd>,</kbd> (or ⚙️) | Open settings, visuals, profiles, and diagnostics |
| **Translations / Romaji** | <kbd>T</kbd> | Toggle secondary translation / Romanization lines |
| **Click-Through Mode** | <kbd>Ctrl</kbd> + <kbd>Shift</kbd> + <kbd>T</kbd> | Pass mouse clicks through to apps underneath |
| **Restore Mouse Focus** | <kbd>Ctrl</kbd> + <kbd>Shift</kbd> + <kbd>M</kbd> | Exit click-through mode |
| **Mini Player** | <kbd>Esc</kbd> (or top-bar icon) | Collapse into a compact floating bar |

---

<details>
<summary><b>⚙️ Settings & Customization Guide</b></summary>

<br>

<div align="center">
  <img src="docs/assets/overlay-settings.png" width="800" alt="Paprika Lyrics Settings Sheet">
</div>

Open Settings (<kbd>Ctrl</kbd> + <kbd>,</kbd>) to configure:

- **Window:** Opacity, backdrop blur, always-on-top, click-through, and compact/split layouts.
- **Lyrics:** Local `.ttml` folder overrides (`ttml/`), secondary translation lines, and custom `.ttf`/`.otf` fonts (`fonts/`).
- **Visuals:** Motion presets (**Off / Subtle / Lively / Wild**) for beat pulses, particle motes, card tilt, and chromatic aberration.
- **Profiles:** Per-player defaults (e.g., separate sync offsets for Spotify, browsers, and VLC).
- **Diagnostics:** Live GSMTC session info, track signatures, resolver status, and cache hits.

> [!NOTE]
> The modular preset/customization engine (`core/customization.py`, `ui/customization.js`, `ui/customization_modules.js`) is an **experimental preview** and its schema may evolve between releases.

</details>

<details>
<summary><b>🛠️ Architecture & Building Locally</b></summary>

<br>

Paprika pairs a Python host process with a WebView2 UI over a batched IPC bridge:

```
Windows Media Session (GSMTC)
         │  core/session.py
         ▼
core/smtc.py  ──────── Transport, Timeline, Metadata ────┐
                                                         │
Lyric Resolver  core/resolver.py                         │
   Spotify ID Match → Spicy Lyrics API → LRCLIB          │
         │                                               │
         ├── core/ttml.py · core/ttml_library.py         │  Syllable Timeline Engine
         └── core/lyrics.py                              │
         ▼                                               ▼
core/beat.py (BPM & Pulse)    core/timeline.py     storage.py (Local Cache)
         │                                               │
         ▼                                               ▼
     ui/app.js  ────────── WebView2 Bridge ──────────  ui/style.css
         ▲
paprika_app.py (pywebview host, Win32 windowing, global hotkeys)
```

- **`core/timeline.py` (`PositionClock`):** Normalizes WinRT timestamps, ages periodic snapshots, absorbs drift, and guards pause/seek transitions.
- **`core/smtc.py` & `core/simpmusic_bridge.py`:** Monitors GSMTC/VLC/SimpMusic sessions and pushes batched track bundles (`window.applyTrackBundle`) to WebView2.
- **`ui/app.js` & `ui/style.css`:** Pre-bakes blurred/posterized backdrops onto a `256×256` offscreen canvas, drives quantized syllable sweeps, and parks `requestAnimationFrame` when paused or hidden.

### Building Binaries

Starting with `v0.4.0`, releases are built with the native **Rust host** (`rust-host/` — `wry` + `tao` + `windows-rs`, ~6.3 MB binary, ~4.9 MB Inno Setup installer). The Python host (`core/`, `paprika_app.py`) remains in the repo as the parity test harness.

```bash
# Build UI bundle, Rust release binary, and Inno Setup installer (if ISCC.exe is installed)
npm run build:rust

# Or build the Rust host binary directly
cd rust-host && cargo build --release
```

> **Automated Releases:** Pushing a `v*` tag (e.g. `git tag v0.4.0 && git push origin v0.4.0`) runs tests, builds the installer and portable zip, generates Winget manifests, and publishes a GitHub Release.

</details>

---

## ❓ FAQ & Troubleshooting

| Issue | Resolution |
| :--- | :--- |
| **Lyrics show line-by-line instead of word-by-word** | Syllable timing requires an approved Spicy Lyrics key (`sl_pk_...`) or a local file in `ttml/`. Without a key, Paprika falls back to line-synced LRCLIB lyrics. |
| **Lyrics are slightly ahead or behind the audio** | Use <kbd>Ctrl</kbd> + <kbd>[</kbd> or <kbd>Ctrl</kbd> + <kbd>]</kbd> to nudge sync in ±50 ms steps (saved per song). |
| **Cannot click or drag the window** | Click-through mode is active. Press <kbd>Ctrl</kbd> + <kbd>Shift</kbd> + <kbd>M</kbd> or <kbd>Ctrl</kbd> + <kbd>Shift</kbd> + <kbd>T</kbd> to restore mouse input. |
| **Duration shows `--:--`** | Some browsers/players omit duration until playback starts. |
| **Clear cached lyrics** | Open *Settings → Diagnostics* and click **Clear lyrics cache**. This clears only `lyrics_cache.json` and preserves your latency offsets, TTML bindings, window geometry, and presets. |
| **Reset all settings and cache** | Exit Paprika and delete the local `.webview/` folder, `user_state.json`, `lyrics_cache.json` (and legacy `spotify_cache.json` if present). |

---

## 🤝 Credits & License

Paprika Lyrics is an **unofficial, independent** open-source Windows client and is not affiliated with, endorsed, or supported by Spicy Lyrics.

- **[Spicy Lyrics API](https://developers.spicylyrics.org)** — Syllable-synced TTML payloads ([Terms](https://developers.spicylyrics.org/terms) · [Privacy](https://developers.spicylyrics.org/privacy)). Paprika enforces Spicy Lyrics' attribution rules (Section 6), 30-day cache cap (Section 7), and no-redistribution rules (Section 5).
- **[LRCLIB](https://lrclib.net/)** — Open community-sourced synced lyrics archive.
- **[pywebview](https://pywebview.flowrl.com/)** — Native Windows WebView2 windowing.
- **[WinRT / winsdk](https://github.com/pywinrt/python-winsdk)** — Windows System Media Transport Controls bindings.

Distributed under the [MIT License](LICENSE).
