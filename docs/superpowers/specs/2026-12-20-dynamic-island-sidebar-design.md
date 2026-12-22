# Dynamic Island Sidebar Revamp — Design Spec

**Date:** 2026-12-20
**Status:** Approved by user direction ("Do the first one… almost like the mac dynamic island, also find a good way to replace or represent the numbers, options like def / auto and stuff")

## Intent & Why

The current right-edge sidebar (`#latency-rail`) has four conflicting CSS override layers in `ui/style.css` (lines ~1754, ~6539, ~7166, ~8802) stacked with `!important` and hard-coded purple colors (`#c084fc`) that clash with the app's Adaptive Glass tokens (`--ui-*`). Beyond the vertical latency slider, most icons duplicate the album-art hover bar while the live tweaks users actually want mid-song remain buried inside the full-window Settings modal that blocks the lyrics.

The revamped sidebar becomes a **macOS Dynamic Island-style adaptive glass pill** anchored on the right edge:
- **Slim collapsed spine (~50px):** quiet, glanceable, muscle-memory Sync fader with organic icon signifiers instead of cramped micro-labels (`DEF`, `AUTO`, `RST`, `+1250ms`).
- **Expandable tabbed wing (~256px):** morphs leftward from the spine (spine stays anchored) to expose live-tweaking controls across 3 compact tabs (`Lyrics`, `Window`, `Hubs`) so users can watch lyrics, blur, beat, opacity, and profiles update without blocking center lyrics.

## Goals / Non-Goals / Anti-Goals

**Goals:**
- Single continuous frosted capsule silhouette with Dynamic Island morphing physics (smooth width/opacity/spring ease, honoring `.reduce-motion`).
- Replace cryptic text pills in the narrow spine with clean visual representations:
  - Readout (`#island-sync-readout`): compact polarity-colored value (`0`, `+50`, `-150`, `+1.2s`; hover shows exact `ms`; clicking resets to `0ms`).
  - Reset (`#sidebar-btn-rst`): subtle reset-arrow icon (`↺`) that dims/tucks when offset is `0ms` and lights up when offset ≠ `0ms`.
  - Default offset (`#sidebar-btn-default-latency`): anchor/bookmark icon with active state dot; labeled **"Default offset"** inside the expanded panel.
  - Auto sync (`#sidebar-btn-auto-latency`): sparkle/auto icon with live active tint; labeled **"Auto sync"** inside the expanded panel with learned ms readout when available.
- Remove all 4 conflicting sidebar CSS blocks and rebuild one clean stylesheet using `--ui-*` Adaptive Glass variables (no hard-coded purple, no `!important` soup).
- Integrate Players & Profiles directly into the `Hubs` tab (no awkward detached popup clipping on small windows).
- Keep all existing runtime/toggle/anti-flicker contracts working (`#latency-rail`, `#latency-slider`, `#latency-rail-plus`, `#latency-rail-minus`, `#latency-rail-value`, `#sidebar-btn-rst`, `#sidebar-btn-default-latency`, `#sidebar-btn-auto-latency`, `#sidebar-btn-pin`, `#sidebar-btn-settings`, `body.hide-quick-controls`, `body.latency-rail-hot .resize-e`, 280ms conceal hysteresis).

**Non-Goals:**
- Changing Python backend APIs or Settings persistence schema.
- Moving transport controls (play/pause/skip) into the sidebar (they stay uncluttered on the album art hover bar).

**Anti-Goals:**
- Do not let the expanded wing obscure center lyrics by default or overflow narrow windows (`max-width: calc(100vw - 84px)` when expanded).
- Do not shrink controls into unusable 24px stubs on short windows; keep spine compact and make the wing body scroll smoothly.

## Approaches Considered

1. **Sync Spine + Tabbed Expandable Wing *(Chosen)*:** Persistent ~50px right-edge Sync spine + leftward morphing ~256px wing with 3 tabs (`Lyrics`, `Window`, `Hubs`). Keeps Sync muscle memory fixed, stays short on compact windows, and decodes spine icons into plain-English labels when expanded.
2. **Slim Rail + Contextual Mini-Popouts:** Single floating card per category. Smaller footprint per click, but prevents tweaking multiple groups together and feels choppy when switching.
3. **Sync Spine + Single Scroll Accordion:** One scrollable vertical list of collapsible sections. Good on tall fullscreen displays, busier on compact windows.

## Architecture & Component Breakdown

### 1. Spine (Collapsed ~50px, always visible when island is revealed)
- Expand / Collapse chevron (`‹` / `›`, `#sidebar-btn-expand`)
- Pin toggle (`#sidebar-btn-pin`)
- Divider
- Sync Up (`▲`, `#latency-rail-plus`, `+50ms`, hold to ramp)
- Compact Sync Readout (`#island-sync-readout` visible; `#latency-rail-value` kept synced for runtime/a11y exact `ms` string)
- Reset Icon (`↺`, `#sidebar-btn-rst`, subtle when `0ms`, accent-lit when non-zero)
- Vertical Sync Fader (`#latency-slider`, `−3000..+3000ms`, 10ms drag granularity, magnetic 0ms snap within `±35ms`)
- Sync Down (`▼`, `#latency-rail-minus`, `−50ms`, hold to ramp)
- Sync Mode Icon Pair: Default Offset (`#sidebar-btn-default-latency`) & Auto Sync (`#sidebar-btn-auto-latency`)
- Divider
- Active Source / Hubs quick button (`#sidebar-current-source` — opens island directly to `Hubs` tab!)
- Settings gear (`#sidebar-btn-settings` — opens full Settings console)

### 2. Expandable Wing (~256px, left of spine inside the same capsule)
- **Top gliding-pill tab bar:** `Lyrics` | `Window` | `Hubs`
- **Tab 1 — Lyrics:**
  - Compact Sync decode strip: `−10` / `0ms` / `+10` nudges + labeled `Default` & `Auto` pills (shows learned ms when Auto applied one)
  - `Text scale` slider (`18–60px` → `onTypeScaleInput`)
  - `Align` segmented control (`Left` | `Center` | `Right` → `applyLyricAlign`)
  - `Romaji` toggle + `Line sync` cycle (`Auto` / `On` / `Off`)
  - Divider → Quick Visuals: `Blur` (`0–60px`), `Beat` (`0–100%`), `Brightness` (`20–100%`), `Motion` (`Full` / `Reduced`)
- **Tab 2 — Window:**
  - Tile toggles: `Always on top`, `Click-through` (+ `Ctrl+Shift+M` hint)
  - Rows: `Window opacity` cycle, `Hover fade` cycle
  - `Track card` visibility toggle + `Card position` (`Left` / `Center`)
  - `Layout` (`Compact` / `Split`) + `Fullscreen` toggle
- **Tab 3 — Hubs:**
  - `Active Players` list with `Auto-Follow` button & click-to-lock (renders directly inside `#island-sources-list`)
  - `Profiles` list with active check, delete for custom profiles, inline `+ New` creator (`#island-profile-list`)
  - Footer link: `Manage in Settings…`
- **Wing Status Footer:** active player dot + profile name + exact live offset readout (`Synced` / `+150ms`).

### 3. Dynamic Island CSS & Behavior
- Single cohesive section in `ui/style.css` replacing all 4 legacy blocks.
- Resting right-edge vertical notch (`#sidebar-edge-hint`) smoothly cues the island without noise.
- Smooth `width` / `opacity` / `transform` morph using `cubic-bezier(0.22, 1, 0.36, 1)`; `transform` & `opacity` disabled gracefully under `.reduce-motion`.
- Expansion state persisted in `Settings` (`sidebarExpanded`, default `'0'`), active tab persisted (`sidebarTab`, default `'lyrics'`).
- Conceal hysteresis preserves the `280ms` anti-flap guard, `::after` hit-bridge, and `body.latency-rail-hot .resize-e { pointer-events: none; }`. Expanding does not close until explicitly collapsed, unpinned, or pointer leaves.

## What's Left to Implementation
- Exact icon SVG geometry and concentric radii tuning.
- Updating obsolete assertions in `tests/test_sidebar_refinement.js` and `tests/test_corner_icons_geometry.js` while keeping `tests/test_sidebar_flicker_fix.js`, `tests/test_latency_rail_runtime.js`, and `tests/test_corner_attribution_and_ui_toggles.js` green.
