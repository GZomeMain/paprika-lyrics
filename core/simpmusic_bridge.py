"""SimpMusic Direct IPC Bridge for Paprika Lyrics.

Provides high-speed, local bidirectional synchronization between SimpMusic (JVM)
and Paprika Lyrics (Python / WebView2).
- SimpMusic -> Paprika: Track transitions, album art, duration, playhead timeline (syncPlayhead)
- Paprika -> SimpMusic: Transport commands (seek, toggle_playback, next, previous)
- Window management: Dock into parent HWND, undock to floating overlay, toggle mini player, toggle fullscreen
"""
from __future__ import annotations

import json
import math
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.request import Request, urlopen

from config import default_latency_for, debug_log
from core.beat import build_beat_plan
from core.lyrics import fetch_lyrics
from core.metadata import extract_clean_metadata, track_cache_key
from core.native_window import dock_to_parent, undock_from_parent, resize_docked, hwnd_for
from core.romanize import enrich_lines_secondary, needs_romanization
from storage import CACHE

SIMPMUSIC_IPC_PORT = 28795
SIMPMUSIC_COMMAND_PORT = 28796


class SimpMusicBridge:
    """Manages the HTTP IPC server connecting SimpMusic directly to Paprika Lyrics."""

    def __init__(self, shutdown_signal: threading.Event):
        self.shutdown_signal = shutdown_signal
        self.window = None
        self.window_api = None
        self.server = None
        self.server_thread = None
        self.is_connected = False
        self.is_playing = False
        self.last_seen_at = 0.0
        self.last_track_sig = None
        self._inflight_track_sig = None
        self.live_position_ms = 0.0
        self.live_is_playing = False
        self.live_updated_at = 0.0
        self.request_generation = 0
        self.last_track_meta = None
        self.is_docked = False
        self.parent_hwnd = None
        self._lock = threading.Lock()

    def touch(self, playing: bool | None = None):
        self.is_connected = True
        self.last_seen_at = time.monotonic()
        if playing is not None:
            self.is_playing = bool(playing)

    def mark_disconnected(self):
        self.is_connected = False
        self.is_playing = False
        self.last_seen_at = 0.0

    @staticmethod
    def _coerce_int(val, default: int = 0) -> int:
        if isinstance(val, bool):
            return default
        try:
            return int(val)
        except (ValueError, TypeError):
            return default

    @staticmethod
    def _coerce_float(val, default: float = 0.0) -> float:
        if isinstance(val, bool):
            return default
        try:
            num = float(val)
            return num if math.isfinite(num) else default
        except (ValueError, TypeError):
            return default

    def request_reload(self):
        with self._lock:
            meta = dict(self.last_track_meta) if isinstance(self.last_track_meta, dict) else None
            if meta is None:
                return
            self.last_track_sig = None
            self._inflight_track_sig = None
        self.handle_sync_track(meta)

    def is_active_owner(self, ttl_s: float = 10.0, other_smtc_playing: bool = False) -> bool:
        if self.is_docked:
            return True
        if not self.is_connected:
            return False
        if self.last_seen_at > 0.0 and (time.monotonic() - self.last_seen_at) > ttl_s:
            self.mark_disconnected()
            return False
        if not self.is_playing and other_smtc_playing:
            return False
        return True

    def set_window(self, window, window_api):
        self.window = window
        self.window_api = window_api

    def _push_js(self, script: str):
        if not self.window:
            return
        try:
            self.window.evaluate_js(script)
        except Exception as exc:
            debug_log("[SimpMusicBridge] evaluate_js failed:", exc)

    def start(self):
        """Starts the local HTTP server on port 28795."""
        bridge_self = self

        class RequestHandler(BaseHTTPRequestHandler):
            def log_message(self, format, *args):
                pass  # Silence normal access logs

            def _send_json(self, status_code: int, data: dict):
                body = json.dumps(data).encode("utf-8")
                self.send_response(status_code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Access-Control-Allow-Origin", "*")
                self.end_headers()
                self.wfile.write(body)

            def do_OPTIONS(self):
                self.send_response(200)
                self.send_header("Access-Control-Allow-Origin", "*")
                self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
                self.send_header("Access-Control-Allow-Headers", "Content-Type")
                self.end_headers()

            def do_GET(self):
                if self.path == "/ping":
                    bridge_self.touch()
                    hwnd = hwnd_for(bridge_self.window) if bridge_self.window else 0
                    is_mini = getattr(bridge_self.window_api, "_mini", False) if bridge_self.window_api else False
                    is_fs = getattr(bridge_self.window_api, "_fullscreen", False) if bridge_self.window_api else False
                    self._send_json(200, {
                        "status": "ok",
                        "app": "PaprikaLyrics",
                        "hwnd": hwnd,
                        "mini": is_mini,
                        "fullscreen": is_fs,
                        "docked": bridge_self.is_docked,
                    })
                else:
                    self._send_json(404, {"error": "Not Found"})

            def do_POST(self):
                try:
                    content_length = int(self.headers.get("Content-Length", 0))
                except (ValueError, TypeError):
                    content_length = -1
                if content_length < 0 or content_length > 2_097_152:
                    self._send_json(400, {"error": "Invalid Content-Length"})
                    return
                raw_body = self.rfile.read(content_length) if content_length > 0 else b"{}"
                try:
                    parsed = json.loads(raw_body.decode("utf-8")) if raw_body else {}
                    data = parsed if isinstance(parsed, dict) else {}
                except Exception:
                    data = {}

                if self.path == "/sync_track":
                    bridge_self.handle_sync_track(data)
                    self._send_json(200, {"status": "ok"})
                elif self.path == "/sync_playhead":
                    bridge_self.handle_sync_playhead(data)
                    self._send_json(200, {"status": "ok"})
                elif self.path == "/window":
                    res = bridge_self.handle_window_action(data)
                    self._send_json(200, {"status": "ok", "result": res})
                elif self.path == "/shutdown":
                    bridge_self.shutdown_signal.set()
                    self._send_json(200, {"status": "ok"})
                    if bridge_self.window:
                        bridge_self.window.destroy()
                else:
                    self._send_json(404, {"error": "Not Found"})

        try:
            self.server = ThreadingHTTPServer(("127.0.0.1", SIMPMUSIC_IPC_PORT), RequestHandler)
            self.server_thread = threading.Thread(target=self.server.serve_forever, daemon=True)
            self.server_thread.start()
            debug_log(f"[SimpMusicBridge] Server listening on http://127.0.0.1:{SIMPMUSIC_IPC_PORT}")
        except Exception as exc:
            debug_log(f"[SimpMusicBridge] Failed to bind port {SIMPMUSIC_IPC_PORT}:", exc)

    def stop(self):
        if self.server:
            try:
                self.server.shutdown()
                self.server.server_close()
            except Exception:
                pass
            self.server = None

    def handle_sync_track(self, data: dict):
        if not isinstance(data, dict):
            return
        title = (data.get("title") or "").strip() if isinstance(data.get("title"), str) else ""
        artist = (data.get("artist") or "").strip() if isinstance(data.get("artist"), str) else ""
        album = (data.get("album") or "").strip() if isinstance(data.get("album"), str) else ""
        duration_ms = max(0, self._coerce_int(data.get("durationMs", 0), 0))
        artwork_url = data.get("artworkUrl") if isinstance(data.get("artworkUrl"), str) else None
        position_ms = max(0.0, self._coerce_float(data.get("positionMs", 0.0), 0.0))
        is_playing = bool(data.get("isPlaying", False))

        if not title and not artist:
            return

        self.touch(playing=is_playing)
        track_sig = f"{title}:{artist}:{duration_ms}"
        pre_scripts = []
        spawn_resolve = False
        gen = 0

        with self._lock:
            self.last_track_meta = {
                "title": title,
                "artist": artist,
                "album": album,
                "durationMs": duration_ms,
                "artworkUrl": artwork_url,
                "positionMs": position_ms,
                "isPlaying": is_playing,
            }
            self.live_position_ms = position_ms
            self.live_is_playing = is_playing
            self.live_updated_at = time.monotonic()

            if track_sig != self.last_track_sig and track_sig != self._inflight_track_sig:
                self._inflight_track_sig = track_sig
                self.request_generation += 1
                gen = self.request_generation
                spawn_resolve = True
                pre_scripts.append(f"window.showLoading({json.dumps(title)}, {json.dumps(artist)});\n")
                if artwork_url:
                    pre_scripts.append(f"window.setCoverArt({json.dumps(artwork_url)}, false);\n")
                else:
                    pre_scripts.append("window.setCoverArt(null);\n")
                if duration_ms > 0:
                    pre_scripts.append(f"window.setTrackDuration({duration_ms});\n")
                else:
                    pre_scripts.append("window.setTrackDuration(null);\n")
                pre_scripts.append(f"window.setPlaybackState({str(is_playing).lower()});\n")
            elif track_sig == self.last_track_sig:
                pre_scripts.append(f"window.setPlaybackState({str(is_playing).lower()});\n")
                pre_scripts.append(f"window.syncPlayhead({position_ms}, 'snap');\n")
            else:
                pre_scripts.append(f"window.setPlaybackState({str(is_playing).lower()});\n")

        for script in pre_scripts:
            self._push_js(script)

        if spawn_resolve:
            def _async_resolve():
                debug_log(f"[SimpMusicBridge] Fetching lyrics for '{title}' - '{artist}'...")
                try:
                    lines, source, track_id, diagnostics = fetch_lyrics(
                        title, artist, duration_ms, album, "SimpMusic"
                    )
                    fetch_ok = True
                except Exception as exc:
                    debug_log("[SimpMusicBridge] fetch_lyrics error:", exc)
                    lines, source, track_id, diagnostics = [], "None", track_sig, {}
                    fetch_ok = False

                with self._lock:
                    if gen != self.request_generation or self.shutdown_signal.is_set():
                        return
                    if fetch_ok:
                        self.last_track_sig = track_sig
                    self._inflight_track_sig = None
                    live_pos = self.live_position_ms
                    live_playing = self.live_is_playing
                    if live_playing and self.live_updated_at > 0.0:
                        live_pos += (time.monotonic() - self.live_updated_at) * 1000.0

                if not fetch_ok:
                    return

                track_key = track_id or track_sig
                stored_offset = CACHE.get_latency(track_key, None)
                saved_offset = (
                    stored_offset if stored_offset is not None
                    else default_latency_for(diagnostics.get("cache"))
                )

                try:
                    beat_plan = build_beat_plan(lines)
                except Exception:
                    beat_plan = None

                attr_dict = diagnostics.get("attribution") or {}
                bundle_json = json.dumps({
                    "lines": lines,
                    "title": title,
                    "artist": artist,
                    "source": source,
                    "elapsedMs": live_pos,
                    "trackKey": track_key,
                    "savedOffset": saved_offset,
                    "beatPlan": beat_plan,
                    "offsetIsDefault": stored_offset is None,
                    "attribution": attr_dict,
                    "diagnostics": diagnostics,
                    "playing": bool(live_playing),
                })

                self._push_js(
                    f"window.applyTrackBundle({bundle_json});\n"
                    f"window.syncPlayhead({live_pos}, 'snap');\n"
                )

                if needs_romanization(lines, source):
                    try:
                        enriched, patches = enrich_lines_secondary(lines, source)
                    except Exception as exc:
                        debug_log("[SimpMusicBridge] romanization failed:", exc)
                        enriched, patches = lines, []
                    with self._lock:
                        still_current = (gen == self.request_generation and not self.shutdown_signal.is_set())
                    if still_current and patches:
                        if source and "local" not in source.lower():
                            try:
                                c_title, p_artist = extract_clean_metadata(title, artist)
                                cache_key = track_cache_key(c_title, p_artist, duration_ms, album)
                                CACHE.update_lyrics_lines(cache_key, enriched)
                            except Exception as exc:
                                debug_log("[SimpMusicBridge] cache update failed:", exc)
                        tk_json = json.dumps(track_key)
                        patches_json = json.dumps(patches)
                        self._push_js(
                            f"window.applySecondaryLines && window.applySecondaryLines({tk_json}, {patches_json});"
                        )

            threading.Thread(target=_async_resolve, daemon=True).start()

    def handle_sync_playhead(self, data: dict):
        if not isinstance(data, dict):
            return
        position_ms = max(0.0, self._coerce_float(data.get("positionMs", 0.0), 0.0))
        is_playing = bool(data.get("isPlaying", False))
        self.touch(playing=is_playing)
        with self._lock:
            self.live_position_ms = position_ms
            self.live_is_playing = is_playing
            self.live_updated_at = time.monotonic()
            if isinstance(self.last_track_meta, dict):
                self.last_track_meta["positionMs"] = position_ms
                self.last_track_meta["isPlaying"] = is_playing
        self._push_js(f"window.setPlaybackState({str(is_playing).lower()});\n")
        self._push_js(f"window.syncPlayhead({position_ms}, 'soft');\n")

    def handle_window_action(self, data: dict) -> bool:
        if not isinstance(data, dict):
            return False
        action = data.get("action", "") if isinstance(data.get("action"), str) else ""
        self.touch()
        if action == "dock":
            parent_hwnd = self._coerce_int(data.get("parentHwnd", 0), 0)
            x = self._coerce_int(data.get("x", 0), 0)
            y = self._coerce_int(data.get("y", 0), 0)
            w = max(50, self._coerce_int(data.get("width", 800), 800))
            h = max(50, self._coerce_int(data.get("height", 600), 600))
            if parent_hwnd and self.window:
                ok = dock_to_parent(self.window, parent_hwnd, x, y, w, h)
                if ok:
                    self.is_docked = True
                    self.parent_hwnd = parent_hwnd
                return ok
        elif action == "resize":
            x = self._coerce_int(data.get("x", 0), 0)
            y = self._coerce_int(data.get("y", 0), 0)
            w = max(50, self._coerce_int(data.get("width", 800), 800))
            h = max(50, self._coerce_int(data.get("height", 600), 600))
            if self.is_docked and self.window:
                return resize_docked(self.window, x, y, w, h)
            elif self.window_api:
                self.window_api.resize_window(w, h)
                return True
        elif action == "undock":
            x = self._coerce_int(data.get("x", 100), 100)
            y = self._coerce_int(data.get("y", 100), 100)
            w = max(50, self._coerce_int(data.get("width", 900), 900))
            h = max(50, self._coerce_int(data.get("height", 600), 600))
            ontop = bool(data.get("onTop", False))
            if self.window:
                ok = undock_from_parent(self.window, x, y, w, h, ontop)
                if ok:
                    self.is_docked = False
                    self.parent_hwnd = None
                    if self.window_api and hasattr(self.window_api, "set_always_on_top"):
                        self.window_api.set_always_on_top(ontop)
                return ok
        elif action == "mini":
            if self.window_api:
                cur_mini = getattr(self.window_api, "_mini", False)
                return self.window_api.set_mini_mode(not cur_mini)
        elif action == "fullscreen":
            if self.window_api:
                return self.window_api.toggle_fullscreen()
        elif action == "settings":
            self._push_js("window.toggleSettings();\n")
            return True
        elif action == "show":
            if self.window:
                self.window.show()
                return True
        elif action == "hide":
            if self.window:
                self.window.hide()
                return True
        return False

    def send_command(self, action: str, **params) -> bool:
        """Sends player actions back to SimpMusic via port 28796."""
        try:
            payload = {"action": action, **params}
            body = json.dumps(payload).encode("utf-8")
            req = Request(
                f"http://127.0.0.1:{SIMPMUSIC_COMMAND_PORT}/command",
                data=body,
                headers={"Content-Type": "application/json"},
            )
            with urlopen(req, timeout=1.0) as resp:
                return resp.status == 200
        except Exception as exc:
            debug_log("[SimpMusicBridge] send_command failed:", exc)
            self.mark_disconnected()
            return False
