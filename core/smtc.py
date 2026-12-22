import asyncio
import base64
import json
import os
import threading
import time
from dataclasses import replace as dc_replace
from winsdk.windows.media.control import (
    GlobalSystemMediaTransportControlsSessionManager as MediaManager,
    GlobalSystemMediaTransportControlsSessionPlaybackStatus as PlaybackStatus,
)

from config import default_latency_for, debug_log
from storage import CACHE
from core.beat import build_beat_plan
from core.lyrics import fetch_lyrics
from core.media_meta import (
    album_for_search,
    build_track_core,
    build_track_signature,
    media_meta_from_smtc,
)
from core.metadata import extract_clean_metadata, normalize_weak_title, track_cache_key
from core.romanize import enrich_lines_secondary, needs_romanization
from core.timeline import (
    PositionClock,
    clamp_rate,
    normalize_timeline,
    sample_age_ms,
    utcnow,
)
from core.vlc_source import VlcSource
from core.resolver import resolve_artwork_url
from core.session import select_session
from core.source_detector import detect_source, source_to_dict


# A discontinuity no larger than this is a move WITHIN the song — a scrub of the
# player's own progress bar, a chapter skip, a click on the site's own seek bar —
# and the UI is asked to ease the lyrics to it (a quarter of a second) rather
# than cut. A bigger move is somewhere else in the song entirely, and sweeping
# that much lyric in 250 ms reads as a glitch rather than as catching up, so
# those land hard. This is a taste bound on one gesture, not a correctness one:
# every track change and play/pause edge is a snap regardless.
GLIDE_MAX_MS = 8000.0

# A duration the UI has not been told yet (see SmtcBridge._pushed_duration).
_UNPUSHED = object()


async def _get_thumbnail_base64(info):
    """Extracts song cover art directly from Windows Media without extra HTTP calls."""
    if not info or not getattr(info, 'thumbnail', None):
        return None
    try:
        from winsdk.windows.storage.streams import DataReader
        stream = await info.thumbnail.open_read_async()
        if not stream or stream.size == 0:
            return None
        reader = DataReader(stream)
        await reader.load_async(stream.size)
        data = bytearray(stream.size)
        reader.read_bytes(data)
        return "data:image/jpeg;base64," + base64.b64encode(data).decode('utf-8')
    except Exception:
        return None


class SmtcBridge:
    """
    Manages Windows System Media Transport Controls (GSMTC).
    Tracks active song changes, handles play/pause/seek, extracts live cover art,
    and isolates Windows COM errors.

    Sessions are PINNED: once lyrics are being shown for a source app, that app
    keeps the overlay until its session disappears. `get_current_session()` alone
    hands over to whatever Windows currently considers "current" — a YouTube
    tab in Edge or a Discord call would silently hijack the lyrics mid-song.
    A different session only takes over after it has been the best candidate for
    a few seconds, so a transitive blip does not steal the overlay either.

    Which session is which is decided by ``core.session`` from what each session
    *reports* (its app id plus the title it is playing), never from Python object
    identity: WinRT hands back a fresh wrapper object for the same session on
    every `get_sessions()` call, so the identity comparisons this used to do
    never matched anything, and every tab of one browser shares an app id.
    """

    # A session that lost the overlay must be the best candidate this long before
    # it is allowed to take it back (seconds).
    HANDOVER_QUIET_S = 4.0

    # How long after a command we sent a contradicting status read is treated as
    # a pre-command echo rather than a real change. SimpMusic reports PLAYING for
    # up to a second after it has paused (measured with tools/smtc_diagnose.py),
    # which made the overlay flip its play button back to "playing".
    COMMAND_SETTLE_S = 1.5

    # One poll of the media session while playing, while paused, and while there
    # is nothing to follow at all (seconds). The UI extrapolates the playhead
    # between polls, so this is only how often the player's own numbers are
    # re-read — not how often the lyrics move. Paused is not slower than playing:
    # how late a resume is noticed is exactly how much of the resumed audio the
    # lyrics missed, and that error is one poll wide. That is why the paused
    # interval is not the relaxed one — it is the interval a resume is measured
    # in, and it is the single biggest remaining delay between pressing play and
    # the words moving.
    PLAYING_POLL_S = 0.25
    PAUSED_POLL_S = 0.25
    PAUSED_BACKOFF_POLL_S = 0.5
    PAUSED_BACKOFF_AFTER_S = 5.0
    SYNC_IGNORE_MS = 50.0
    IDLE_POLL_S = 1.2

    # While a player that says it is PLAYING has blanked its timeline — the
    # measured signature of a site-side seek — the next republish is the news the
    # lyrics are waiting for. The position is already sitting in the player, so
    # the only cost of looking is a timeline read; waiting a full interval for it
    # would be most of the delay the user sees between seeking and the lyrics
    # arriving.
    BLANK_POLL_S = 0.15

    # Metadata that arrives in stages (a browser publishes the album and the
    # duration after the title, sometimes seconds later) must not be mistaken for
    # a new song. A duration that was unknown and is now known is a refinement;
    # two known durations this far apart are a different recording — and even
    # then the change is confirmed over TRACK_SETTLE_S first, so a value that
    # flaps cannot restart the lyrics on every poll.
    TRACK_SETTLE_S = 1.0
    DURATION_CHANGE_MS = 1500.0

    # VLC's status.json reports `time` in whole seconds, so its position is a
    # bucket rather than a point (see PositionClock.observe).
    VLC_QUANTIZED_MS = 1000.0

    def __init__(self, shutdown_event: threading.Event):
        self.shutdown_event = shutdown_event
        self.current_session = None
        self.event_loop: asyncio.AbstractEventLoop | None = None
        self.request_generation = 0
        # The pywebview window, kept so a command can reconcile the UI with its
        # actual outcome instead of waiting for the next poll tick.
        self.window = None
        # Monotonic playhead clock: owns the projection, the stall bound and the
        # meaning of a jump (see core.timeline). Reset on a real session or track
        # change, never per tick.
        self.clock = PositionClock()
        # The session whose lyrics are on screen, and the app it belongs to (used
        # as a preference when that exact session is gone). Both are computed
        # from what sessions report, never from object identity.
        self.followed_key = ""
        self.pinned_app_id = ""
        self.locked_source_key: str | None = None
        self._last_available_sources: list = []
        self.challenger_since: tuple[str, float] | None = None
        # The next position this bridge sends is a place the UI must land on
        # exactly (a track change, a seek, a play/pause transition) rather than a
        # drift it may ease into.
        self._force_snap = False
        # The length the player last published for the track whose core signature
        # this is, so that a blank timeline (a seek) cannot take a known song's
        # length away from the UI — and a new track cannot inherit the previous
        # one's.
        self._length_core = ""
        self._length_ms: float | None = None
        # The length the UI has been told. _UNPUSHED rather than None, because
        # "this player publishes no length" is itself something to say once.
        self._pushed_duration: object = _UNPUSHED
        # The track currently loaded into the UI: the core signature (title and
        # artist) decides a change outright, the full one (album and duration)
        # only after TRACK_SETTLE_S of agreement.
        self._loaded_core = ""
        self._loaded_full = ""
        self._loaded_album = ""
        self._loaded_duration: float | None = None
        self._inflight_core = ""
        self._inflight_full = ""
        self._fetch_task: asyncio.Task | None = None
        self._fetch_retry_after = 0.0
        self._last_playing = False
        self.audio_engine = None
        self.simpmusic_bridge = None
        self._simpmusic_owning = False
        self._pending_full: str | None = None
        self._pending_since = 0.0
        self._current_title = ""
        self._current_artist = ""
        # Whether the UI has already been told that nothing is playing at all.
        self._idle = False
        # Whether the selected player publishes a usable timeline at all, and a
        # signature of the last shape we logged/pushed so neither happens per tick.
        self._timeline_published: bool | None = None
        self._timeline_signature = None
        # The playback state a command of ours should have produced, and when.
        self._expect_playing: bool | None = None
        self._expect_at = 0.0
        # VLC 3.x never appears in GSMTC; when no media session exists we poll
        # its HTTP interface instead. Password comes from the environment
        # (VLC_HTTP_PASSWORD / VLC_HTTP_HOST / VLC_HTTP_PORT).
        try:
            vlc_port = int(os.getenv("VLC_HTTP_PORT", "8080"))
        except (ValueError, TypeError):
            vlc_port = 8080
        self.vlc = VlcSource(
            password=os.getenv("VLC_HTTP_PASSWORD", ""),
            host=os.getenv("VLC_HTTP_HOST", "127.0.0.1"),
            port=vlc_port,
        )
        # The whole VLC checkpoint is initialized HERE, not on the first pass of
        # run(): `_vlc_tick` reads both, and state that only exists once the loop
        # has started makes the tick uncallable (and untestable) on its own.
        self._vlc_track_sig = ""
        self._vlc_last_playing = False
        self._paused_since: float | None = None
        self._last_pushed_pos_ms: float | None = None
        self._last_pushed_wall: float = 0.0
        self._last_pushed_playing: bool | None = None
        self._last_pushed_rate: float = 1.0
        # Also initialized here: a local-TTML change can arrive before the
        # listener loop has started, and it must not be lost.
        self.reload_requested = False

    def set_simpmusic_bridge(self, bridge):
        self.simpmusic_bridge = bridge

    def set_audio_engine(self, engine):
        self.audio_engine = engine

    def _notify_audio_playing(self, playing: bool):
        eng = self.audio_engine
        if eng is not None:
            try:
                eng.set_playing(bool(playing))
            except Exception:
                pass

    async def _enrich_secondary_async(
        self, window, lines, source, title, artist, duration_ms, album,
        track_key, f_gen=None, vlc_sig=None,
    ):
        if not needs_romanization(lines, source):
            return
        loop = self.event_loop or asyncio.get_running_loop()
        try:
            enriched, patches = await loop.run_in_executor(
                None, enrich_lines_secondary, lines, source
            )
        except asyncio.CancelledError:
            return
        except Exception as exc:
            debug_log("Secondary romanization failed:", exc)
            return
        if not patches or self.shutdown_event.is_set():
            return
        if f_gen is not None and f_gen != self.request_generation:
            return
        if vlc_sig is not None and vlc_sig != self._vlc_track_sig:
            return
        # Update disposable cache entry strictly preserving its original saved_at.
        if source and "local" not in source.lower():
            try:
                c_title, p_artist = extract_clean_metadata(title, artist)
                cache_key = track_cache_key(c_title, p_artist, duration_ms, album)
                CACHE.update_lyrics_lines(cache_key, enriched)
            except Exception as exc:
                debug_log("Failed to persist enriched secondary lines:", exc)
        try:
            tk_json = json.dumps(track_key)
            patches_json = json.dumps(patches)
            window.evaluate_js(f"window.applySecondaryLines && window.applySecondaryLines({tk_json}, {patches_json});")
        except Exception as exc:
            debug_log("Failed to push secondary lines:", exc)

    def has_other_playing_session(self) -> bool:
        for item in self._last_available_sources:
            src = item.get("source") or {}
            if item.get("playing") and src.get("id") != "simpmusic" and src.get("group") != "simpmusic":
                return True
        return False

    # =========================================================================
    # Media Control Actions (Called from UI Buttons / Seeking)
    # =========================================================================
    #
    # Every command goes through `_dispatch`, and every outcome is reported:
    # a `try_*_async` call that returns False, or a session whose loop is not
    # running, used to be indistinguishable from success — the click vanished and
    # the user was left guessing whether the player or the overlay was broken.
    def toggle_playback(self):
        self._dispatch(self._do_toggle(), "pl_pause")

    def seek_position(self, target_ms: float):
        self._dispatch(self._do_seek(target_ms), "seek",
                       val=f"{int(target_ms / 1000)}")

    def skip_next(self):
        self._dispatch(self._do_skip_next(), "pl_next")

    def skip_previous(self):
        self._dispatch(self._do_skip_previous(), "pl_previous")

    def _dispatch(self, coro, vlc_command: str, **vlc_params):
        """Runs a transport coroutine on the loop that owns the session.

        The command must target the same session the metadata came from; when
        there is no session at all, VLC (which never appears in GSMTC) is the
        only fallback. A session with a dead loop is a bug in this process, so it
        is reported rather than silently dropping the user's click.
        """
        if self.current_session is not None:
            loop = self.event_loop
            if loop is not None and loop.is_running():
                asyncio.run_coroutine_threadsafe(coro, loop)
            else:
                coro.close()
                debug_log("[SMTC] command dropped: event loop not running")
                self._report("transport", False, "event loop not running")
            return

        coro.close()
        if self.vlc.configured:
            self.vlc.command(vlc_command, **vlc_params)
        else:
            debug_log("[SMTC] command dropped: no media session and VLC is not configured")
            self._report("transport", False, "no media session")

    def _report(self, action: str, ok: bool, detail: str = "", verified=None):
        """Logs a command's outcome and pushes it to the UI.

        Nothing about this is per-frame: transport commands are user-initiated.
        """
        debug_log(f"[SMTC] {action}: ok={bool(ok)} {detail}")
        payload = {"action": action, "ok": bool(ok), "detail": detail}
        if verified is not None:
            payload["verified"] = bool(verified)
        self._push_js(f"window.transportResult({json.dumps(payload)});")

    def _push_js(self, script: str):
        """Best-effort evaluate_js: the UI may not have loaded yet."""
        if self.window is None:
            return
        try:
            self.window.evaluate_js(script)
        except Exception as exc:
            debug_log("[SMTC] evaluate_js failed:", exc)

    def _is_playing(self, session) -> bool:
        try:
            playback = session.get_playback_info()
            return bool(playback) and playback.playback_status == PlaybackStatus.PLAYING
        except Exception:
            return False

    def _playback_state(self):
        """(is_playing, playback_rate) for the current session, safely."""
        try:
            playback = self.current_session.get_playback_info() if self.current_session else None
        except Exception as exc:
            debug_log("[SMTC] playback info read failed:", exc)
            playback = None
        if not playback:
            return False, 1.0
        status = getattr(playback, "playback_status", None)
        return (status == PlaybackStatus.PLAYING,
                clamp_rate(getattr(playback, "playback_rate", None)))

    def _effective_playing(self, is_playing: bool) -> bool:
        """The playback state to show, ignoring a stale post-command echo.

        When a player keeps reporting the PRE-command status for a moment after
        accepting our command, obeying it flips the play button back and then
        forward again. Within the settle window the commanded state wins.
        """
        if (self._expect_playing is not None
                and bool(is_playing) != self._expect_playing
                and time.monotonic() - self._expect_at < self.COMMAND_SETTLE_S):
            return self._expect_playing
        self._expect_playing = None
        return bool(is_playing)

    def _reconcile_playback(self, playing: bool):
        """Reflect a command's outcome immediately instead of a tick later."""
        self._expect_playing = bool(playing)
        self._expect_at = time.monotonic()
        self._push_js(f"window.setPlaybackState({str(bool(playing)).lower()});")

    async def _do_skip_next(self):
        await self._do_skip("next", "try_skip_next_async")

    async def _do_skip_previous(self):
        await self._do_skip("previous", "try_skip_previous_async")

    async def _do_skip(self, label: str, method: str):
        session = self.current_session
        if not session:
            return
        try:
            ok = bool(await getattr(session, method)())
        except Exception as exc:
            debug_log(f"[SMTC] skip {label} failed:", exc)
            self._report(f"skip_{label}", False, repr(exc))
            return
        if ok:
            # A different track: nothing about the old timeline carries over, and
            # the UI must land on the new song's position rather than glide there
            # from this one's.
            self.clock.reset()
            self._force_snap = True
        self._report(f"skip_{label}", ok, "accepted" if ok else "player refused")

    async def _do_toggle(self):
        session = self.current_session
        if not session:
            return
        playing_before = self._is_playing(session)
        try:
            # The combined toggle is what Windows' own media controls use, and
            # the action players advertise for it (SimpMusic reports
            # is_play_pause_toggle_enabled=True). Picking play-vs-pause from a
            # status read instead races the player: SimpMusic's reported status
            # flaps back to PLAYING for about a second after a state change
            # (measured), which sent a pause to an already-paused player — a
            # click that visibly did nothing.
            ok = bool(await session.try_toggle_play_pause_async())
            if not ok:
                ok = await self._fallback_play_pause(session)
        except Exception as exc:
            debug_log("[SMTC] toggle failed:", exc)
            self._report("toggle", False, repr(exc))
            return
        if ok:
            self._reconcile_playback(not playing_before)
        self._report("toggle", ok, "accepted" if ok else "player refused")

    async def _fallback_play_pause(self, session) -> bool:
        """Status-directed play/pause, only when the combined toggle is refused."""
        try:
            playback = session.get_playback_info()
            if playback and playback.playback_status == PlaybackStatus.PLAYING:
                return bool(await session.try_pause_async())
            return bool(await session.try_play_async())
        except Exception as exc:
            debug_log("[SMTC] play/pause fallback failed:", exc)
            return False

    async def _do_seek(self, target_ms: float):
        session = self.current_session
        if not session:
            return
        target_ms = float(target_ms)
        try:
            # WinRT TimeSpan is in 100-nanosecond units: 1 ms = 10,000 units.
            # Verified against the installed bindings with tools/smtc_diagnose.py
            # (a seek lands on the requested position for players that publish a
            # timeline, so the argument form is not the bug here).
            time_span = int(target_ms * 10_000)
            was_playing = self._is_playing(session)
            # Our clock follows the command immediately, and the player's
            # pre-seek echo is ignored until it catches up. Without this the
            # overlay was yanked back to where the user seeked FROM, once per
            # poll, for as long as the player took to move (see PositionClock).
            self.clock.note_seek(target_ms, time.monotonic())
            self._force_snap = True
            ok = bool(await session.try_change_playback_position_async(time_span))
            if not ok:
                # Refused: believe the player again instead of holding a position
                # it never went to. The UI rolls its own optimistic move back on
                # the same report.
                self.clock.cancel_seek()
            if ok and was_playing:
                # Only nudge playback if it was already playing — seeking while
                # paused must never start the track. Some players flip to paused
                # on a seek inside the current item, so re-assert play.
                await session.try_play_async()
            self._report("seek", ok, f"target={int(target_ms)}ms",
                         verified=bool(self._timeline_published))
        except Exception as exc:
            self.clock.cancel_seek()
            debug_log("[SMTC] seek failed:", exc)
            self._report("seek", False, f"target={int(target_ms)}ms {exc!r}")

    # =========================================================================
    # Timeline Reads
    # =========================================================================
    def _read_timeline(self):
        """One normalized timeline reading, or None when it cannot be read.

        Single read point for position, duration and seek bounds, so the UI can
        never be fed values that came from different snapshots of a moving
        timeline.
        """
        if not self.current_session:
            return None
        try:
            timeline = self.current_session.get_timeline_properties()
        except Exception as exc:
            debug_log("[SMTC] timeline read failed:", exc)
            return None
        if timeline is None:
            return None
        return normalize_timeline(
            start=getattr(timeline, "start_time", None),
            end=getattr(timeline, "end_time", None),
            position=getattr(timeline, "position", None),
            updated=getattr(timeline, "last_updated_time", None),
            min_seek=getattr(timeline, "min_seek_time", None),
            max_seek=getattr(timeline, "max_seek_time", None),
        )

    def _note_timeline(self, sample):
        """Log the timeline's shape when it changes, and tell the UI about it.

        Deliberately not per tick: the interesting event is a player that starts
        or stops publishing a timeline, not the number itself.
        """
        self._timeline_published = sample.published
        signature = (sample.published, sample.duration_ms, sample.max_seek_ms,
                     sample.start_ms is not None)
        if signature == self._timeline_signature:
            return
        self._timeline_signature = signature
        debug_log(
            f"[SMTC] timeline: published={sample.published} "
            f"start_ms={sample.start_ms} position_ms={sample.position_ms} "
            f"duration_ms={sample.duration_ms} max_seek_ms={sample.max_seek_ms}"
        )
        # The pin is only set once an app has held the overlay; report the
        # session's own app id until then, so the UI is never told "no player".
        self._push_transport_state(
            self.pinned_app_id or self._session_app_id(self.current_session),
            sample.published, sample.duration_ms)

    def _push_transport_state(self, app_id: str, timeline_ok: bool,
                              duration_ms: float | None):
        """Tells the UI what this player's transport can actually do.

        The overlay can only be honest about a missing duration or a missing
        timeline if it says so; the diagnostics panel shows these three facts.
        Includes normalized source realization metadata for the profile & sync engine.
        """
        title = getattr(self, '_current_title', '')
        artist = getattr(self, '_current_artist', '')
        source_info = detect_source(app_id, title=title, artist=artist)
        state = {
            "app": app_id or "",
            "timeline": bool(timeline_ok),
            "duration": bool(duration_ms and duration_ms > 0),
            "source": source_to_dict(source_info),
            "available_sources": getattr(self, "_last_available_sources", []),
            "locked_source_key": self.locked_source_key,
            "is_source_locked": bool(self.locked_source_key),
        }
        self._push_js(f"window.setTransportState({json.dumps(state)});")

    def _publish_duration(self, window, duration_ms):
        """Tell the UI the track's length, and remember only what it was TOLD.

        ``_pushed_duration`` answers "what does the UI currently know", so it is
        recorded *after* the call, not before it. Recording it first meant a
        delivery that never landed — the page still loading, an exception thrown
        by any bridge call in the same tick, a webview that has reloaded — was
        never retried, and the bar read ``--:--`` for the rest of a song whose
        length the player had been publishing all along. That is the reported
        "the end time does not show even for apps which do provide the timeline":
        the length was known here and never reached there.

        Retrying every tick until it lands is the same choice the playhead makes
        (step 4 of the loop): a redundant ``setTrackDuration`` is one idempotent
        JS call, while a lost one costs the user their end time until the next
        track. ``None`` is a value like any other — it is how the UI is told that
        this player publishes no length — so it is recorded and re-sent on the
        same terms as a number.
        """
        if duration_ms == self._pushed_duration:
            return
        try:
            window.evaluate_js(
                f"window.setTrackDuration({json.dumps(duration_ms)});")
        except Exception as exc:
            # Deliberately NOT recorded: the next tick tries again instead of
            # believing a UI that never heard us.
            debug_log("[SMTC] could not push the track length; will retry:", exc)
            return
        self._pushed_duration = duration_ms

    def _read_tick(self, playing: bool, rate: float):
        """One timeline read for a whole tick: ``(reading, sample)``.

        The reading is where the playhead is *now*, plus whether that was a jump
        the UI must land on, or None when there is nothing honest to report.
        Returning None rather than 0.0 matters: 0.0 is a valid position, so a
        failed read used to present itself as a legitimate "at the start" and
        silently disabled every correction.

        The sample comes back too because it is the only read this tick makes: the
        position, the duration and the track signature are then guaranteed to
        describe the same instant of a moving timeline, and the player's timeline
        is a live WinRT object that is another chance to catch mid-write on every
        extra look.

        A player with no position state (never published a timeline, or zeroed it
        after a seek — see ``normalize_timeline``) answers None here as well;
        nothing is invented to fill the gap. Extrapolation between real samples is
        the clock's job; see core.timeline.PositionClock.
        """
        sample = self._read_timeline()
        if sample is None:
            return None, None
        # One instant for the whole tick. Every clock call below shares it, so
        # the tick's own latency (metadata reads, lyric fetch, artwork) cannot
        # move the anchored position — that drift is exactly the "always a beat
        # behind until I pause" lag, and stamping once removes it for free.
        now_monotonic = time.monotonic()
        self._note_timeline(sample)
        if not sample.published:
            # Nothing readable, but the transport state is still real, and a
            # player that stops publishing a timeline while it is paused must not
            # leave the clock believing it was playing through the pause.
            self.clock.note_playing(playing, now_monotonic)
            if playing:
                # A blank timeline is also what a browser left behind right after
                # a seek while it carried on PLAYING (measured: ~4s of zeros with
                # a live stamp, then the new position). Pushing nothing here let
                # the UI free-run from its stale anchor with no correction at
                # all — the reported "a site-side seek does not sync until I
                # pause". The clock's answer is a held, leashed position: better
                # to park the lyrics at the last known truth than to run them on
                # uncontrolled, and the publish that lands later is the move the
                # UI glides to (or a snap, if it moved further than
                # GLIDE_MAX_MS).
                parked = self.clock.observe(None, now_monotonic, playing=True)
                return parked, sample
            return None, sample
        # How long ago the player wrote that position. A browser republishes it
        # every few seconds, and reading it as "now" was the largest single
        # source of late lyrics; the clock ages it back to the present instead.
        age = sample_age_ms(sample.updated_at, utcnow())
        reading = self.clock.observe(
            sample.position_ms, now_monotonic, playing=playing,
            rate=rate, duration_ms=sample.duration_ms, sample_age_ms=age)
        return reading, sample

    def _read_playhead(self, playing: bool, rate: float):
        """The playhead reading alone, for callers that need nothing else.

        Thin wrapper over ``_read_tick`` for the diagnostic tool and the tests;
        the listener loop takes the sample too so one read serves the whole tick.
        """
        reading, _sample = self._read_tick(playing, rate)
        return reading

    def _get_position_ms(self) -> float | None:
        """The current playhead in ms, or None when there is none to report.

        Thin wrapper over `_read_playhead` for the diagnostic tool and tests; the
        listener loop uses the Reading so it can tell a drift from a jump.
        """
        playing, rate = self._playback_state()
        reading = self._read_playhead(playing=playing, rate=rate)
        return reading.position_ms if reading is not None else None

    def _push_playhead(self, reading):
        """Send the playhead to the UI, telling it how to take the new value.

        Three modes, because there are three different things a position report
        can be:

        * ``snap`` — the lyrics must LAND on it now. A track change, a player
          skip, the first reading of a track, a play/pause edge, or a move too
          large to animate.
        * ``glide`` — a real move the UI should travel to. A seek inside the song
          whose size is one the eye can follow, where easing reads as the wipe
          catching up rather than as a jump.
        * ``soft`` — ordinary drift the UI is free to absorb as a decaying
          correction.
        * ``hold`` — the clock had no fresh sample and is reporting its leashed
          projection (see ``Reading.held``). The number is the best estimate
          available but it is NOT a correction: sent as drift it dragged the
          wipe back to a parked position on every poll, which stalled real-time
          sync on players that publish rarely or blank their timeline (browsers
          after a site-side seek, SimpMusic) and re-swept the syllables already
          passed. The UI keeps its own 1x projection on a hold.

        The bridge decides because it is the only side that sees the chronology
        of samples — the UI used to guess from a 900 ms threshold, and every
        guess it got wrong was a visible reset.
        """
        if self._force_snap:
            mode = "snap"
        elif reading.held:
            mode = "hold"
        elif not reading.discontinuity:
            mode = "soft"
        elif reading.jump_ms is not None and reading.jump_ms <= GLIDE_MAX_MS:
            mode = "glide"
        else:
            # A move with no measured size is one the clock could not compare
            # against anything (the first reading of a session): there is nothing
            # to glide along, so it lands.
            mode = "snap"
        self._force_snap = False
        # Project to push time, not read time. The tick reads the player once
        # up front, then spends real time on metadata/lyric payloads before it
        # gets here; pushing the read-time value would anchor the UI whole
        # projection that far behind the audio. Same leash as the clock, no
        # extra SMTC read, and a paused clock projects to its frozen anchor.
        try:
            live_ms = self.clock.position_now()
        except Exception:
            live_ms = None
        if live_ms is None:
            live_ms = reading.position_ms

        now_mono = time.monotonic()
        cur_playing = bool(getattr(self.clock, "playing", self._last_playing))
        cur_rate = float(getattr(self.clock, "rate", 1.0) or 1.0)
        if (
            mode == "soft"
            and self._last_pushed_pos_ms is not None
            and cur_playing == self._last_pushed_playing
            and cur_rate == self._last_pushed_rate
        ):
            elapsed_ms = (now_mono - self._last_pushed_wall) * 1000.0 * cur_rate if cur_playing else 0.0
            projected_ms = self._last_pushed_pos_ms + elapsed_ms
            if abs(live_ms - projected_ms) < self.SYNC_IGNORE_MS:
                return

        self._last_pushed_pos_ms = float(live_ms)
        self._last_pushed_wall = now_mono
        self._last_pushed_playing = cur_playing
        self._last_pushed_rate = cur_rate
        self._push_js(f"window.syncPlayhead({live_ms:.1f}, "
                      f"{json.dumps(mode)});")

    def _get_duration_ms(self) -> float | None:
        """Total track length in ms, or None when the player does not publish one.

        Duration is `end_time - start_time` (the timeline's own origin), not the
        raw `end_time`: it used to be right by accident for players that keep the
        origin at zero and wrong for anyone who does not.
        """
        sample = self._read_timeline()
        if sample is None:
            return None
        return sample.duration_ms

    # =========================================================================
    # Background Listener Loop
    # =========================================================================
    async def run(self, window):
        self.event_loop = asyncio.get_running_loop()
        # Kept so a transport command can reconcile the UI with its outcome.
        self.window = window

        try:
            manager = await MediaManager.request_async()
        except Exception as exc:
            print(f"⚠️ [SMTC] Could not connect to Windows Media Manager: {exc}")
            return

        self._vlc_last_playing = False
        self._vlc_track_sig = ""
        # Set when something outside the audio source invalidates the lyrics
        # currently on screen (the user just bound a local TTML file, or cleared
        # one). The loop treats it exactly like a track change: refetch, reload,
        # re-render — without waiting for the song to end.
        self.reload_requested = False
        self._last_playing = False
        self._inflight_core = ""
        self._inflight_full = ""
        self._fetch_task = None
        self._fetch_retry_after = 0.0

        while not self.shutdown_event.is_set():
            # The tick rate is the player's poll rate, not the UI's frame rate:
            # the overlay extrapolates the playhead between reads.
            sleep_duration = self.PAUSED_POLL_S

            try:
                chosen = await self._pick_session(manager)
                session = chosen["session"] if chosen else None
                self.current_session = session

                if session is None:
                    if self._simpmusic_owning:
                        self._idle = False
                        await asyncio.sleep(self.PAUSED_POLL_S)
                        continue
                    vlc_state = await self._vlc_tick_async(window)
                    if vlc_state is None:
                        if not self._idle:
                            self._idle = True
                            self._last_playing = False
                            self._loaded_core = ""
                            self._loaded_full = ""
                            self._inflight_core = ""
                            self._inflight_full = ""
                            self._vlc_track_sig = ""
                            self._vlc_last_playing = False
                            self._pushed_duration = _UNPUSHED
                            self._paused_since = None
                            self._last_pushed_pos_ms = None
                            window.evaluate_js("window.setPlaybackState(false);")
                            self._notify_audio_playing(False)
                            window.evaluate_js("window.setCoverArt(null);")
                        # Sleep longer when no media player is active
                        await asyncio.sleep(self.IDLE_POLL_S)
                        continue
                    self._idle = False
                    self._loaded_core = ""
                    self._loaded_full = ""
                    self._inflight_core = ""
                    self._inflight_full = ""
                    self._last_playing = False
                    await asyncio.sleep(self.vlc.poll_interval(vlc_state))
                    continue
                self._idle = False
                if self._vlc_track_sig or self._vlc_last_playing:
                    self._vlc_track_sig = ""
                    self._vlc_last_playing = False

                playing, rate = self._playback_state()
                # A status read taken within the settle window of our own command
                # may still be the pre-command value (measured on SimpMusic).
                is_playing = self._effective_playing(playing)

                # One timeline read per tick, through the clock: it ages the
                # player's snapshot to the present, projects it forward within
                # what that player's own refresh cadence justifies, and says
                # whether the result drifted or jumped. The sample it came from
                # serves the rest of the tick — the duration and the signature.
                reading, sample = self._read_tick(playing=is_playing, rate=rate)

                if is_playing != self._last_playing:
                    self._last_playing = is_playing
                    self._force_snap = True
                    self._notify_audio_playing(is_playing)
                    window.evaluate_js(f"window.setPlaybackState({str(is_playing).lower()});")

                # Read track metadata safely. The duration comes from this tick's
                # single timeline read and is used for everything downstream — the
                # signature, the lyrics lookup and the UI's total — so the three
                # can never disagree.
                info = chosen.get("info")
                if info is None:
                    info = await session.try_get_media_properties_async()
                published_duration = sample.duration_ms if sample is not None else None
                meta = media_meta_from_smtc(info, duration_ms=published_duration)
                title, artist, metadata_source = normalize_weak_title(
                    meta.raw_title, meta.raw_artist)
                meta = dc_replace(meta, raw_title=title, raw_artist=artist)
                album = album_for_search(meta)
                app_id = chosen["app_id"]

                # Computed from the REPAIRED title/artist, so the signature
                # matches what fetch_lyrics will search for. Album and duration
                # join the key so same-name tracks on different albums reload
                # instead of reusing the previous track's lyrics.
                track_core = build_track_core(meta, app_id)
                if track_core != self._loaded_core:
                    self._pushed_duration = _UNPUSHED
                if published_duration is not None:
                    self._length_core, self._length_ms = track_core, published_duration
                duration_ms = published_duration
                if duration_ms is None and self._length_core == track_core:
                    duration_ms = self._length_ms
                meta = dc_replace(meta, duration_ms=duration_ms)
                track_sig = build_track_signature(meta, app_id)

                # 2. The track's length, announced before the lyric work below:
                self._publish_duration(window, duration_ms)

                # 3. Track Change Detected: launch non-blocking lyric fetch
                fetch_active = self._fetch_task is not None and not self._fetch_task.done()
                active_core = self._inflight_core if fetch_active else self._loaded_core
                active_full = self._inflight_full if fetch_active else self._loaded_full

                should_load = False
                if self.reload_requested:
                    self.reload_requested = False
                    self._pending_full = None
                    self._fetch_retry_after = 0.0
                    should_load = bool(title)
                elif track_core != active_core:
                    self._pending_full = None
                    self._fetch_retry_after = 0.0
                    should_load = bool(title)
                elif track_sig != active_full:
                    if self._metadata_only_refined(duration_ms):
                        self._loaded_full = track_sig
                        self._loaded_album = album
                        self._loaded_duration = duration_ms
                        if fetch_active:
                            self._inflight_full = track_sig
                        self._pending_full = None
                    elif self._pending_full != track_sig:
                        self._pending_full = track_sig
                        self._pending_since = time.monotonic()
                    elif time.monotonic() - self._pending_since >= self.TRACK_SETTLE_S:
                        self._pending_full = None
                        should_load = True
                else:
                    self._pending_full = None

                if should_load and time.monotonic() >= self._fetch_retry_after:
                    self.request_generation += 1
                    gen = self.request_generation
                    self._inflight_core = track_core
                    self._inflight_full = track_sig

                    if self._fetch_task is not None and not self._fetch_task.done():
                        self._fetch_task.cancel()

                    self.clock.reset()
                    self._last_pushed_pos_ms = None
                    self._force_snap = True

                    window.evaluate_js(f"window.showLoading({json.dumps(title)}, {json.dumps(artist)});")

                    cover_data = await _get_thumbnail_base64(info)
                    window.evaluate_js(f"window.setCoverArt({json.dumps(cover_data)}, false);")

                    async def _push_hires_artwork(t, a, g):
                        try:
                            url = await self.event_loop.run_in_executor(
                                None, resolve_artwork_url, t, a
                            )
                            if url and g == self.request_generation and not self.shutdown_event.is_set():
                                window.evaluate_js(
                                    f"window.setCoverArt({json.dumps(url)}, true);"
                                )
                        except Exception as exc:
                            debug_log("Hi-res artwork push failed:", exc)

                    self.event_loop.create_task(_push_hires_artwork(title, artist, gen))

                    async def _fetch_and_load(
                        f_title, f_artist, f_dur, f_album, f_meta_src,
                        f_core, f_sig, f_app_id, f_gen,
                    ):
                        try:
                            lines, source, track_id, diagnostics = await self.event_loop.run_in_executor(
                                None, fetch_lyrics, f_title, f_artist, f_dur, f_album, f_meta_src
                            )
                        except asyncio.CancelledError:
                            return
                        except Exception as exc:
                            debug_log("Lyrics fetch failed; will retry:", exc)
                            if f_gen == self.request_generation:
                                self._inflight_core = ""
                                self._inflight_full = ""
                                self._fetch_retry_after = time.monotonic() + 2.0
                            return

                        if (
                            f_gen != self.request_generation
                            or self.shutdown_event.is_set()
                            or self.current_session is None
                            or self._simpmusic_owning
                        ):
                            return

                        cur_playing, cur_rate = self._playback_state()
                        live_playing = self._effective_playing(cur_playing)
                        live_reading, _live_sample = self._read_tick(playing=live_playing, rate=cur_rate)
                        initial_elapsed_ms = (
                            live_reading.position_ms
                            if live_reading is not None and live_reading.position_ms is not None
                            else 0.0
                        )
                        track_key = track_id or f_sig
                        stored_offset = CACHE.get_latency(track_key, None)
                        saved_offset = (
                            stored_offset if stored_offset is not None
                            else default_latency_for(diagnostics.get("cache"))
                        )

                        lines_json = json.dumps(lines)
                        if len(lines_json) > 2_000_000:
                            debug_log(f"Large lyrics payload for '{f_title}': {len(lines_json)} chars")

                        try:
                            beat_plan = build_beat_plan(lines)
                        except Exception as exc:
                            debug_log("Beat plan failed:", exc)
                            beat_plan = None
                        if beat_plan:
                            debug_log(
                                f"Beat plan: {beat_plan['bpm']} BPM, "
                                f"{len(beat_plan['runs'])} pulse run(s), "
                                f"coherence {beat_plan['stats']['coherence']}"
                            )

                        attr_dict = diagnostics.get("attribution") or {}
                        bundle_json = json.dumps({
                            "lines": lines,
                            "title": f_title,
                            "artist": f_artist,
                            "source": source,
                            "elapsedMs": initial_elapsed_ms,
                            "trackKey": track_key,
                            "savedOffset": saved_offset,
                            "beatPlan": beat_plan,
                            "offsetIsDefault": stored_offset is None,
                            "attribution": attr_dict,
                            "diagnostics": diagnostics,
                            "playing": bool(live_playing),
                        })
                        window.evaluate_js(f"window.applyTrackBundle({bundle_json});")
                        self._last_playing = live_playing
                        self._notify_audio_playing(live_playing)
                        self._push_transport_state(f_app_id, bool(self._timeline_published), f_dur)

                        self._loaded_core = f_core
                        self._loaded_full = f_sig
                        self._loaded_album = f_album
                        self._loaded_duration = f_dur

                        if needs_romanization(lines, source):
                            self.event_loop.create_task(
                                self._enrich_secondary_async(
                                    window, lines, source, f_title, f_artist,
                                    f_dur, f_album, track_key, f_gen=f_gen,
                                )
                            )

                    self._fetch_task = self.event_loop.create_task(
                        _fetch_and_load(
                            title, artist, duration_ms, album, metadata_source,
                            track_core, track_sig, app_id, gen,
                        )
                    )

                # 4. Push the playhead. This side is the clock: it is the only
                #    one that has seen the player's snapshot, aged it to the
                #    present and decided whether the position drifted or jumped,
                #    and the UI's own 1x projection is nothing more than
                #    interpolation between these reports. So one goes out every
                #    tick; the UI drops the ones that agree with where its wipe
                #    already is and eases the rest in (SYNC_IGNORE_MS /
                #    SYNC_SNAP_MS). Sending them only when a sample happened to
                #    change is what let a player which republishes rarely — or a
                #    reporting gap after a resume — leave the lyrics behind with
                #    nothing left to correct them.
                if reading is not None and reading.position_ms is not None:
                    self._push_playhead(reading)

                if is_playing:
                    self._paused_since = None
                    paused_poll = self.PAUSED_POLL_S
                else:
                    now_mono = time.monotonic()
                    if self._paused_since is None:
                        self._paused_since = now_mono
                    paused_poll = (
                        self.PAUSED_BACKOFF_POLL_S
                        if (now_mono - self._paused_since) >= self.PAUSED_BACKOFF_AFTER_S
                        else self.PAUSED_POLL_S
                    )

                sleep_duration = (self.BLANK_POLL_S
                                  if (sample is not None and not sample.published
                                      and is_playing)
                                  else (self.PLAYING_POLL_S if is_playing
                                        else paused_poll))

            except Exception as exc:
                # Catch disconnected sessions when a player is closed — but say
                # so, because a tick that dies silently is a sync bug nobody can
                # report.
                debug_log("[SMTC] tick failed:", exc)
                self.current_session = None

            await asyncio.sleep(sleep_duration)

    def _metadata_only_refined(self, duration_ms) -> bool:
        """Whether a signature change is a player filling in a missing field.

        The album and the duration are the two fields players publish late, so a
        change in them alone is far more often metadata catching up than a
        different recording — and reloading on it restarts the lyrics of a song
        that never changed. A different *recording* of the same title and artist
        (live vs studio, remaster, a longer edit) shows up as a duration that was
        already known and now differs by more than a rounding error.
        """
        previous, current = self._loaded_duration, duration_ms
        if previous is None or current is None:
            return True
        return abs(float(current) - float(previous)) < self.DURATION_CHANGE_MS

    def _session_app_id(self, session) -> str:
        try:
            return session.source_app_user_model_id or ""
        except Exception:
            return ""

    def _prepare_vlc_state(self, window, state):
        if state is None:
            return None, None, False, ""
        is_playing = state.playing
        if is_playing != self._vlc_last_playing:
            self._vlc_last_playing = is_playing
            self._force_snap = True
            window.evaluate_js(f"window.setPlaybackState({str(is_playing).lower()});")

        if not state.title:
            return state, None, False, ""

        track_sig = f"vlc:::{state.title}:::{state.artist}:::{state.album}:::{int(state.length_ms or 0)}"
        if self.reload_requested:
            self.reload_requested = False
            self._vlc_track_sig = ""
        changed = track_sig != self._vlc_track_sig
        if changed:
            self._vlc_track_sig = track_sig
            self.clock.reset()
            self._last_pushed_pos_ms = None
            self._force_snap = True
            window.evaluate_js(f"window.showLoading({json.dumps(state.title)}, {json.dumps(state.artist)});")
            window.evaluate_js("window.setCoverArt(null);")

        reading = None
        if state.position_ms is not None:
            reading = self.clock.observe(
                state.position_ms, time.monotonic(), playing=is_playing,
                duration_ms=state.length_ms, quantized_ms=self.VLC_QUANTIZED_MS)
        return state, reading, changed, track_sig

    def _finish_vlc_lyrics(self, window, state, reading, track_sig, lines, source, diagnostics):
        if self.shutdown_event.is_set():
            return
        lines_json = json.dumps(lines)
        stored_offset = CACHE.get_latency(track_sig, None)
        saved_offset = (stored_offset if stored_offset is not None
                        else default_latency_for(diagnostics.get("cache")))
        seed_ms = (reading.position_ms
                   if reading is not None and reading.position_ms is not None
                   else 0)
        try:
            beat_plan = build_beat_plan(lines)
        except Exception:
            beat_plan = None
        attr_dict = diagnostics.get("attribution") or {}
        bundle_json = json.dumps({
            "lines": lines,
            "title": state.title,
            "artist": state.artist,
            "source": source,
            "elapsedMs": seed_ms,
            "trackKey": track_sig,
            "savedOffset": saved_offset,
            "beatPlan": beat_plan,
            "offsetIsDefault": stored_offset is None,
            "attribution": attr_dict,
            "diagnostics": diagnostics,
            "playing": bool(state.playing),
        })
        window.evaluate_js(f"window.applyTrackBundle({bundle_json});")
        self._notify_audio_playing(bool(state.playing))
        self._push_transport_state("VLC", True, state.length_ms)
        if self.event_loop is not None and needs_romanization(lines, source):
            try:
                self.event_loop.create_task(
                    self._enrich_secondary_async(
                        window, lines, source, state.title, state.artist,
                        state.length_ms, state.album, track_sig, vlc_sig=track_sig,
                    )
                )
            except Exception as exc:
                debug_log("Failed to schedule VLC romanization:", exc)

    def _finalize_vlc_tick(self, window, state, reading):
        self._publish_duration(window, state.length_ms or None)
        if reading is not None and reading.position_ms is not None:
            self._push_playhead(reading)
        return state

    def _vlc_tick(self, window):
        """Synchronous VLC poll cycle (retained for direct unit test invocation)."""
        state = self.vlc.poll()
        state, reading, changed, track_sig = self._prepare_vlc_state(window, state)
        if state is None:
            return None
        if not state.title:
            return state
        if changed:
            try:
                lines, source, _tid, diagnostics = fetch_lyrics(
                    state.title, state.artist, state.length_ms, state.album, "filename")
                self._finish_vlc_lyrics(window, state, reading, track_sig, lines, source, diagnostics)
            except Exception as exc:
                debug_log("VLC lyric fetch failed:", exc)
                self._vlc_track_sig = ""
        return self._finalize_vlc_tick(window, state, reading)

    async def _vlc_tick_async(self, window):
        """Non-blocking VLC poll cycle run inside the asyncio listener loop."""
        loop = self.event_loop or asyncio.get_running_loop()
        state = await loop.run_in_executor(None, self.vlc.poll)
        if state is not None and not state.playing and not state.title:
            return None
        state, reading, changed, track_sig = self._prepare_vlc_state(window, state)
        if state is None:
            return None
        if not state.title:
            return state
        if changed:
            try:
                lines, source, _tid, diagnostics = await loop.run_in_executor(
                    None, fetch_lyrics,
                    state.title, state.artist, state.length_ms, state.album, "filename"
                )
                if self._vlc_track_sig == track_sig:
                    self._finish_vlc_lyrics(window, state, reading, track_sig, lines, source, diagnostics)
            except Exception as exc:
                debug_log("VLC lyric fetch failed:", exc)
                if self._vlc_track_sig == track_sig:
                    self._vlc_track_sig = ""
        return self._finalize_vlc_tick(window, state, reading)

    async def _pick_session(self, manager):
        """
        The session the overlay should follow.

        Wrapper around the pure policy in ``core.session``: it turns the live
        sessions into plain descriptors — including the one piece of identity
        that tells two tabs of the same browser apart, the title each session
        says it is playing — lets the policy decide, and maps the chosen key
        back to the session object.

        Reading each session's title is what forces this to be asynchronous, and
        it is not optional: `get_sessions()` hands back new wrapper objects every
        call, so "is this the session we were following" and "which of these tabs
        is playing" can only be answered from what the sessions say about
        themselves. The read is reused by the caller, so choosing a session does
        not cost a second look at its metadata.
        """
        try:
            sessions = list(manager.get_sessions())
        except Exception as exc:
            debug_log("[SMTC] session enumeration failed:", exc)
            sessions = []
        if not sessions:
            if self.followed_key:
                # The session we were following is gone: neither VLC nor the idle
                # path inherits its timeline, and the UI must land wherever the
                # next source says instead of gliding from the old playhead.
                self.followed_key = ""
                self.clock.reset()
                self._force_snap = True
            self.pinned_app_id = ""
            self.challenger_since = None
            return None

        descriptors = []
        available_sources = []
        for index, live in enumerate(sessions):
            app_id = self._session_app_id(live)
            info = None
            title = ""
            artist = ""
            try:
                info = await live.try_get_media_properties_async()
                title = getattr(info, "title", "") or ""
                artist = getattr(info, "artist", "") or ""
            except Exception as exc:
                debug_log("[SMTC] session properties read failed:", exc)
            title = " ".join(str(title).split())
            artist = " ".join(str(artist).split())
            # The app id alone merges every tab of one browser, which is exactly
            # the confusion this key exists to remove. With no title to report,
            # the slot in the session list is the best remaining identity.
            key = f"{app_id}\u0001{title}" if title else f"{app_id}\u0001#{index}"
            is_play = self._is_playing(live)
            src_desc = detect_source(app_id, title=title, artist=artist)
            descriptors.append({
                "key": key,
                "app_id": app_id,
                "playing": is_play,
                "session": live,
                "info": info,
                "title": title,
                "artist": artist,
                "source": src_desc,
            })
            available_sources.append({
                "key": key,
                "app_id": app_id,
                "title": title,
                "artist": artist,
                "playing": is_play,
                "source": source_to_dict(src_desc),
                "is_current": False,
                "is_locked": False,
            })

        previous = self.followed_key
        other_smtc_playing = any(
            d["playing"] and d["source"].id != "simpmusic" and d["source"].group != "simpmusic"
            for d in descriptors
        )
        lock_targets_other = bool(
            self.locked_source_key
            and self.locked_source_key not in ("simpmusic",)
            and "simpmusic" not in self.locked_source_key.lower()
            and "brahmkshatriya" not in self.locked_source_key.lower()
        )
        simpmusic_owns = bool(
            self.simpmusic_bridge is not None
            and not lock_targets_other
            and self.simpmusic_bridge.is_active_owner(other_smtc_playing=other_smtc_playing)
        )
        if simpmusic_owns:
            if not self._simpmusic_owning:
                self._simpmusic_owning = True
                self.followed_key = ""
                self.clock.reset()
                self._force_snap = True
                self._loaded_core = ""
                self._loaded_full = ""
                self._inflight_core = ""
                self._inflight_full = ""
            descriptors = [
                d for d in descriptors
                if d["source"].id != "simpmusic" and d["source"].group != "simpmusic"
            ]
        elif self._simpmusic_owning:
            self._simpmusic_owning = False
            self.followed_key = ""
            self.clock.reset()
            self._force_snap = True
            self._loaded_core = ""
            self._loaded_full = ""
            self._inflight_core = ""
            self._inflight_full = ""

        self._last_available_sources = available_sources

        if not descriptors:
            return None

        chosen_key, self.followed_key, self.challenger_since = select_session(
            descriptors, previous if not simpmusic_owns else self.followed_key,
            self.challenger_since, time.monotonic(),
            pinned_app_id=self.pinned_app_id, quiet_s=self.HANDOVER_QUIET_S,
            locked_key=self.locked_source_key,
        )
        if previous and chosen_key != previous:
            self.clock.reset()
            self._force_snap = True

        for item in available_sources:
            item["is_current"] = (item["key"] == chosen_key)
            item["is_locked"] = bool(self.locked_source_key and (
                self.locked_source_key in (item["key"], item["app_id"], item["source"]["id"], item["source"]["group"])
            ))

        self._last_available_sources = available_sources

        if chosen_key is None:
            return None
        for descriptor in descriptors:
            if descriptor["key"] == chosen_key:
                self.pinned_app_id = descriptor["app_id"]
                return descriptor
        return None

    def _run_on_loop(self, fn):
        loop = self.event_loop
        if loop is not None and loop.is_running():
            loop.call_soon_threadsafe(fn)
        else:
            fn()

    def lock_source(self, key_or_id: str | None):
        """Locks playback tracking to a specific media session or source app."""
        clean = key_or_id.strip() if key_or_id else None

        def _apply():
            self.locked_source_key = clean
            self.followed_key = ""
            self.clock.reset()
            self._force_snap = True
            self.reload_requested = True

        self._run_on_loop(_apply)

    def unlock_source(self):
        """Unlocks source lock and returns to automatic player selection."""
        def _apply():
            self.locked_source_key = None
            self.followed_key = ""
            self.clock.reset()
            self._force_snap = True
            self.reload_requested = True

        self._run_on_loop(_apply)

    def request_reload(self):
        """Asks the loop to reload the current track's lyrics."""
        def _apply():
            self.reload_requested = True

        self._run_on_loop(_apply)

    def get_available_sources(self) -> list:
        """Returns the list of currently detected active media sessions."""
        return list(getattr(self, "_last_available_sources", []))

    def start(self, window):
        """Entry point for the pywebview background worker thread."""
        asyncio.run(self.run(window))