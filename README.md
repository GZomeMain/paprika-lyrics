<div align="center">

<img src="assets/icon.png" width="96" alt="Paprika Lyrics Icon">

# Paprika Lyrics

**Studio-accurate, syllable-by-syllable lyrics floating on your Windows desktop.**

Bring an Apple Music-style animated lyrics overlay to whatever your PC is playing. Native Rust host (~6.3 MB), frameless, and powered by Windows' native media session service (GSMTC) — zero audio or microphone permissions required by default (with opt-in local WASAPI loopback for Beat Sync).

[![CI](https://github.com/GZomeMain/paprika-lyrics/actions/workflows/ci.yml/badge.svg)](https://github.com/GZomeMain/paprika-lyrics/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/GZomeMain/paprika-lyrics?color=purple&label=Release)](https://github.com/GZomeMain/paprika-lyrics/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/GZomeMain/paprika-lyrics/total?color=purple&label=Downloads)](https://github.com/GZomeMain/paprika-lyrics/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Rust](https://img.shields.io/badge/Rust-wry%20%C2%B7%20tao%20%C2%B7%20windows--rs-orange.svg)](#️-architecture--building-locally)
[![Platform: Windows](https://img.shields.io/badge/Platform-Windows%2010%2F11-0078D6.svg)](#-quick-start)

[**⬇️ Download Latest Release (v0.4.0)**](https://github.com/GZomeMain/paprika-lyrics/releases/latest) · [Features](#-features) · [Supported Players](#-supported-players) · [Quick Start](#-quick-start) · [Controls](#️-controls--shortcuts) · [FAQ](#-faq--troubleshooting)

<br>

https://github.com/user-attachments/assets/daa4370a-36d6-488a-907b-60a2d2e28301

</div>

---

## ✨ Features

- **Native Rust Host (`v0.4.0`)** — Lightweight ~6.34 MB release binary (~4.94 MB Inno Setup installer) built with `wry`, `tao`, and `windows-rs` for instant startup and low idle overhead.
- **Keyless Multi-Provider Syllable-Synced Lyrics** — Automatic waterfall checked in order: Local `.ttml` (`ttml/`) → Spicy Lyrics *(optional `sl_pk_` key)* → **BiniLyrics** → **Better Lyrics** → **Unison** → **Better Lyrics Portato** → **AMLL TTML DB** → **NetEase YRC** → *(QQ Music QRC hook, off by default)* → **LRCLIB** line-sync fallback.
- **Lyric Spring Physics & Interlude Indicator** — Critically damped spring scrolling/syllable engine with Apple Music-style 3-dot intro and interlude countdowns.
- **3-Mode Adaptive Backdrop** — Choose between **Cover + Aurora**, **Vibrant Mesh**, and **Classic Cover**, backed by an offscreen `256×256` cover bake and quantized `--fill`/`--lfill` sweeps for smooth 60–144 Hz rendering.
- **Opt-In Local WASAPI Beat Sync** — Optional local loopback FFT (`realfft`) for kick/bass pulse reactivity. Runs entirely on-device and is off by default.
- **Rich Font Picker** — Searchable, paginated Windows system fonts, custom `.ttf`/`.otf`/`.woff`/`.woff2` imports (`fonts/`), and a dedicated **Ad-libs & Harmony** secondary font role.
- **Fluent Desktop Overlay** — Borderless frameless window, always-on-top, click-through + peek mode, mini player, fullscreen, system tray, and GitHub Releases update check.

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
| **Other GSMTC Players** | Full Sync | Works with any Windows app that reports media progress via SMTC |

*Note: Apps that do not publish playback position/progress updates via Windows SMTC will not support automatic lyric syncing. (SimpMusic docking, VLC Lua HTTP polling, and Windows autostart are not included in the Rust host.)*

---

## 🚀 Quick Start

### Option A: Prebuilt Windows Binary (Recommended)

Download either package from [**Releases**](https://github.com/GZomeMain/paprika-lyrics/releases/latest):

| Package | Format | Best For |
| :--- | :--- | :--- |
| **`PaprikaLyrics-Setup-windows-x64.exe`** | Inno Setup Installer *(Recommended)* | Per-user install, Start Menu shortcut, clean uninstall |
| **`PaprikaLyrics-windows-x64.zip`** | Portable Folder | Instant launch (`paprika-lyrics.exe` + `ui/` + `assets/`), easy access to `fonts/` and `ttml/` |

1. Run `PaprikaLyrics-Setup-windows-x64.exe`, **or** extract `PaprikaLyrics-windows-x64.zip` (keep `paprika-lyrics.exe`, `ui/`, and `assets/` together in the same folder).
2. Launch **Paprika Lyrics** (`paprika-lyrics.exe`) and play music in any supported player.

> [!TIP]
> **Windows SmartScreen:** Because binaries are unsigned, SmartScreen may show *"Windows protected your PC"* on first launch. Click **More info → Run anyway** to proceed.

### Option B: Run from Source

**Requirements:** Windows 10 (1809+) or Windows 11 (64-bit) with Microsoft Edge WebView2 (preinstalled on Windows 11 and modern Windows 10), Node.js 22+ (for building `ui/app.js`), and stable Rust (or Python 3.10–3.13 for the parity test harness).

```bash
git clone https://github.com/GZomeMain/paprika-lyrics.git
cd paprika-lyrics
npm ci
npm run build:ui

# Native Rust host (recommended)
cd rust-host && cargo run --release

# Legacy Python parity host
pip install -r requirements.txt
python paprika_app.py
```

> [!NOTE]
> **Spicy Lyrics API (Optional):**
> Paprika delivers **keyless syllable/word-synced lyrics out of the box** via BiniLyrics, Better Lyrics, Unison, Better Lyrics Portato, AMLL TTML DB, and NetEase YRC (with LRCLIB as the line-sync fallback). If you also have an approved Spicy Lyrics **publishable key** (`sl_pk_...`), you can optionally add it in **Settings (<kbd>Ctrl</kbd> + <kbd>,</kbd>) → Lyrics** or `.env` (`SPICY_API_KEY`) to prioritize it first. Secret keys (`sl_sk_...`) are rejected per [Spicy Lyrics Developer Terms](https://developers.spicylyrics.org/terms).

---

## ⌨️ Controls & Shortcuts

| Action | Shortcut / Gesture | Scope | Description |
| :--- | :--- | :--- | :--- |
| **Nudge Sync Offset** | <kbd>Ctrl</kbd> + <kbd>[</kbd> / <kbd>Ctrl</kbd> + <kbd>]</kbd> | Global | Shift sync by ±50 ms (saved per song) |
| **Toggle Click-Through** | <kbd>Ctrl</kbd> + <kbd>Shift</kbd> + <kbd>T</kbd> | Global | Pass mouse clicks through to apps underneath |
| **Toggle Peek Mode** | <kbd>Ctrl</kbd> + <kbd>Shift</kbd> + <kbd>M</kbd> | Global | Temporarily interact while click-through is enabled |
| **Reset Sync Offset** | <kbd>Ctrl</kbd> + <kbd>0</kbd> or <kbd>Ctrl</kbd> + <kbd>\\</kbd> | In-window | Reset current song's offset to default |
| **Settings** | <kbd>Ctrl</kbd> + <kbd>,</kbd> (or ⚙️) | In-window | Open settings, providers, visuals, fonts, and diagnostics |
| **Translations / Romaji** | <kbd>T</kbd> | In-window | Toggle secondary translation / Romanization lines |
| **Fullscreen** | <kbd>F11</kbd> | In-window | Toggle borderless fullscreen |
| **Lyric Zoom** | <kbd>Ctrl</kbd> + <kbd>Scroll</kbd> | In-window | Scale lyric font size up or down |
| **Search Settings** | <kbd>/</kbd> | Settings open | Focus the Settings search input |
| **Close Topmost Layer** | <kbd>Esc</kbd> | In-window | Dismiss dropdown → popup → Settings → Mini Player → Fullscreen |
| **Move / Resize** | Drag header or window edges | In-window | Reposition or resize the overlay |

---

<details>
<summary><b>⚙️ Settings & Customization Guide</b></summary>

<br>

<div align="center">
  <img src="docs/assets/overlay-settings.png" width="800" alt="Paprika Lyrics Settings Sheet">
</div>

Open Settings (<kbd>Ctrl</kbd> + <kbd>,</kbd>) to configure:

- **Window:** Opacity, hover-fade, always-on-top, click-through, and compact/split layouts.
- **Lyrics:** Online provider priority & toggles, local `.ttml` folder overrides (`ttml/`), secondary translation/romanization lines, and searchable Windows system fonts + custom `.ttf`/`.otf`/`.woff`/`.woff2` imports (`fonts/`) + **Ad-libs & Harmony** font role.
- **Visuals:** 3 backdrop modes (**Cover + Aurora**, **Vibrant Mesh**, **Classic Cover**), motion presets, particle effects, and opt-in local WASAPI Beat Sync.
- **Profiles:** Per-player defaults (e.g., separate sync offsets per source app).
- **Diagnostics:** Live GSMTC session info, track signatures, provider chain, and cache controls.

</details>

<details>
<summary><b>🛠️ Architecture & Building Locally</b></summary>

<br>

Paprika pairs a native **Rust host** (`rust-host/`) with a shared vanilla JS/CSS **WebView2 UI** (`frontend/src/` → `ui/`):

```text
rust-host/src/
├── main.rs                 Event loop, page_ready gate, IPC wiring
├── ipc.rs                  JSON-RPC bridge & pywebview-compat shim
├── storage.rs              Atomic user_state.json persistence
├── fonts.rs                System font registry + custom font library
├── romanize.rs             Async zh/ko/ja/Cyrillic romanization
├── updater.rs              GitHub Releases semver update checker
├── audio/loopback.rs       Opt-in WASAPI loopback FFT (realfft)
├── media/
│   ├── smtc.rs             WinRT GSMTC sessions, scoring, chunked cover art
│   └── timeline.rs         PositionClock (drift & seek smoothing)
├── lyrics/
│   ├── parser.rs           LRC / YRC / QRC / syllable parser
│   ├── ttml.rs             Apple Music / AMLL TTML parser (roxmltree)
│   └── ttml_library.rs     Local TTML scanner & read-only snapshot lookup
├── providers/
│   ├── mod.rs              Waterfall orchestrator & cooldown/retry logic
│   ├── cache.rs            Disposable lyrics_cache.json store
│   ├── spicy.rs            Spicy Lyrics API (optional sl_pk_ key)
│   ├── binilyrics.rs       BiniLyrics / LyricsPlus provider
│   ├── better_lyrics.rs    Better Lyrics TTML provider
│   ├── unison.rs           Unison community TTML provider
│   ├── amll.rs             AMLL TTML DB (CC0 CDN)
│   ├── netease.rs          NetEase YRC word-synced provider
│   └── lrclib.rs           LRCLIB line-sync fallback
└── win/
    ├── window.rs           Frameless WS_CAPTION strip, DWM corners, click-through
    ├── hotkeys.rs          Global hotkey registration (global-hotkey)
    └── tray.rs             System tray icon & menu (tray-icon / muda)

frontend/src/ ──esbuild──▶ ui/app.js + ui/style.css + ui/index.html
```

*(The Python host in `core/`, `paprika_app.py`, and `tests/` remains in the repository as the parity test harness.)*

### Building Binaries

```bash
# Build UI bundle, Rust release binary, and Inno Setup installer (if ISCC.exe is installed)
npm run build:rust

# Or build the Rust host binary directly
cd rust-host && cargo build --release
```

> **Automated Releases:** Pushing a `v*` tag (e.g. `git tag v0.4.0 && git push origin v0.4.0`) runs tests, builds the Inno Setup installer and portable zip, generates Winget manifests, and publishes a GitHub Release.

</details>

---

## ❓ FAQ & Troubleshooting

| Issue | Resolution |
| :--- | :--- |
| **Lyrics show line-by-line instead of word-by-word** | Keyless syllable/word-synced providers (BiniLyrics, Better Lyrics, Unison, Better Lyrics Portato, AMLL TTML DB, NetEase YRC) run automatically. A track falls back to line-synced LRCLIB only when no syllable source matches it. You can also drop a `.ttml` file into `ttml/`. |
| **Lyrics are slightly ahead or behind the audio** | Press <kbd>Ctrl</kbd> + <kbd>[</kbd> or <kbd>Ctrl</kbd> + <kbd>]</kbd> to nudge sync in ±50 ms steps (saved per song). <kbd>Ctrl</kbd> + <kbd>0</kbd> or <kbd>Ctrl</kbd> + <kbd>\\</kbd> resets it. |
| **Cannot click or drag the window** | Click-through mode is active. Press <kbd>Ctrl</kbd> + <kbd>Shift</kbd> + <kbd>T</kbd> to exit click-through or <kbd>Ctrl</kbd> + <kbd>Shift</kbd> + <kbd>M</kbd> to peek. |
| **Duration shows `--:--`** | Some browsers/players omit duration until playback starts or lyric `endTimeMs` is loaded. |
| **Clear cached lyrics** | Open *Settings → Diagnostics* and click **Clear lyrics cache**. This clears only `lyrics_cache.json` and preserves your latency offsets, TTML bindings, window geometry, and presets. |
| **Reset all settings and cache** | Exit Paprika and delete the local WebView2 profile folder, `user_state.json`, and `lyrics_cache.json`. |

---

## 🤝 Credits & License

Paprika Lyrics is an **unofficial, independent** open-source Windows client and is not affiliated with, endorsed, or supported by Spicy Lyrics or any listed lyric provider.

- **[wry](https://github.com/tauri-apps/wry)**, **[tao](https://github.com/tauri-apps/tao)**, and **[windows-rs](https://github.com/microsoft/windows-rs)** — Native Windows windowing, WebView2 host, and WinRT/Win32 bindings.
- **[Spicy Lyrics API](https://developers.spicylyrics.org)** — Optional syllable-synced TTML payloads ([Terms](https://developers.spicylyrics.org/terms) · [Privacy](https://developers.spicylyrics.org/privacy)).
- **Community Keyless Providers:** **BiniLyrics**, **Better Lyrics**, **Unison**, **Better Lyrics Portato**, **[AMLL TTML DB](https://github.com/amll-dev/amll-ttml-db)**, **NetEase**, and **[LRCLIB](https://lrclib.net/)**.

Distributed under the [MIT License](LICENSE).
