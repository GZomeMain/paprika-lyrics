import unittest
from unittest import mock
from types import SimpleNamespace

import config
from core.lyrics import (
    _build_diagnostics,
    _count_syllables,
    _lines_look_corrupt,
    _lyrics_cache_key,
)


def _lead(text, ms):
    return {"text": text, "startTimeMs": ms, "isBackground": False, "words": []}


class CorruptPayloadTest(unittest.TestCase):
    """A cached payload that stacked repeated performances onto one timestamp must
    never be served, even though its version tag looks current."""

    def test_stacked_duplicate_lines_are_corrupt(self):
        # Exactly the shape the collapsing bug wrote: one chorus performance
        # stamped four times on the same instant.
        lines = [_lead("Screamin' for me, baby", 40590) for _ in range(4)]
        self.assertTrue(_lines_look_corrupt(lines))

    def test_identical_text_at_one_instant_is_enough(self):
        lines = [_lead("Control yourself", 85330) for _ in range(3)]
        self.assertTrue(_lines_look_corrupt(lines))

    def test_repeated_chorus_at_its_own_times_is_fine(self):
        lines = [_lead("Screamin' for me, baby", ms) for ms in (40515, 50014, 107039, 116536)]
        self.assertFalse(_lines_look_corrupt(lines))

    def test_two_simultaneous_lead_lines_are_tolerated(self):
        lines = [_lead("Hold me", 1_000), _lead("Hold me", 1_000)]
        self.assertFalse(_lines_look_corrupt(lines))

    def test_simultaneous_backing_vocals_are_not_duplicates(self):
        lines = [_lead("Like you're gonna die", 42_883)]
        lines += [{"text": "Ah-ah", "startTimeMs": 42_883, "isBackground": True, "words": []}
                  for _ in range(6)]
        self.assertFalse(_lines_look_corrupt(lines))

    def test_untimed_payload_is_never_flagged(self):
        # Line-only fallbacks have no startTimeMs at all; every line would sit at 0.
        lines = [{"text": "Hold me", "words": []} for _ in range(5)]
        self.assertFalse(_lines_look_corrupt(lines))
        self.assertFalse(_lines_look_corrupt([_lead("Hold me", 0) for _ in range(5)]))

    def test_tolerates_missing_or_malformed_input(self):
        self.assertFalse(_lines_look_corrupt(None))
        self.assertFalse(_lines_look_corrupt([{}, "junk", {"text": None, "startTimeMs": 5}]))
        self.assertFalse(_lines_look_corrupt([_lead("", 5) for _ in range(4)]))


class CountSyllablesTest(unittest.TestCase):
    def test_counts_nested_syllables(self):
        lines = [
            {"words": [{"syllables": [1, 2]}, {"syllables": [3]}]},
            {"words": [{"syllables": [4]}]},
        ]
        self.assertEqual(_count_syllables(lines), 4)

    def test_tolerates_missing_or_malformed_words(self):
        self.assertEqual(_count_syllables([{}, {"words": None}, {"words": [{}]}]), 0)
        self.assertEqual(_count_syllables(None), 0)


class DiagnosticsTest(unittest.TestCase):
    def test_syllable_timing_when_syllables_exist(self):
        lines = [{"words": [{"syllables": [1]}]}]
        diag = _build_diagnostics("Spicy (Apple Music)", "miss", lines, 1, "abcdefghijklmnopqrstuv")
        self.assertEqual(diag["timing"], "Syllable")
        self.assertEqual(diag["cache"], "miss")
        self.assertEqual(diag["lines"], 1)
        self.assertEqual(diag["syllables"], 1)
        self.assertEqual(diag["track_id"], "abcdefghijklmnopqrstuv")

    def test_syllable_count_is_derived_when_not_supplied(self):
        diag = _build_diagnostics("LRCLIB", "hit", [{"words": [{"syllables": [1, 2, 3]}]}])
        self.assertEqual(diag["syllables"], 3)
        self.assertEqual(diag["timing"], "Syllable")

    def test_line_timing_when_no_syllables(self):
        diag = _build_diagnostics("LRCLIB", "hit", [{"words": [], "text": "hello"}], 0)
        self.assertEqual(diag["timing"], "Line")
        self.assertEqual(diag["cache"], "hit")

    def test_empty_payload_reports_none(self):
        diag = _build_diagnostics("None", "miss", [], 0)
        self.assertEqual(diag["timing"], "None")
        self.assertEqual(diag["lines"], 0)
        self.assertFalse(diag["track_id"])
        # The UI also surfaces whether the API key was present at all.
        self.assertIn("api_key", diag)

    def test_report_names_the_build_and_the_payload_format(self):
        """
        A resolve report is what a user pastes into a bug report, so it has to
        name the build it came from — and the payload format separately, because
        that one versions the cache and moves on its own schedule. Both are read
        from config.py rather than restated as literals here, so this test cannot
        drift away from the source of truth it is checking.
        """
        diag = _build_diagnostics("Spicy (Apple Music)", "hit", [{"words": []}], 0)
        self.assertEqual(diag["app_version"], config.APP_VERSION)
        self.assertEqual(diag["parser_version"], config.PARSER_VERSION)
        self.assertTrue(diag["app_version"], "the app version must not be blank")


class PipelineLatencyTest(unittest.TestCase):
    """
    The Spicy chain must not wait on LRCLIB.

    LRCLIB is only a timing reference for the minority of payloads with flat
    syllables lacking their own text; passing `lrclib_future.result` lazily
    keeps total latency at max(LRCLIB, ID + Spicy) instead of blocking Spicy
    HTTP on a slow LRCLIB response.
    """

    def test_spicy_chain_fetches_before_lrclib_completes(self):
        import threading
        import time as _time
        import core.lyrics as L

        release = threading.Event()
        lrclib_calls = []

        def slow_lrclib(*a, **k):
            lrclib_calls.append(a)
            release.wait(timeout=5)      # simulates a hung/slow LRCLIB
            return []

        def fast_resolve(*a, **k):
            return "tid_123"

        fetch_calls = []

        def fake_fetch(track_id, lrclib_lines=None, lrclib_getter=None):
            fetch_calls.append((track_id, lrclib_lines, callable(lrclib_getter)))
            # LRCLIB is still blocked here: the chain must already have called us.
            self.assertFalse(release.is_set(),
                             "Spicy fetch happened after LRCLIB finished — it is blocked again")
            self.assertIsNone(lrclib_lines,
                              "lrclib_lines must not be eagerly evaluated before fetch_spicy_with_id")
            self.assertTrue(callable(lrclib_getter),
                            "fetch_lyrics must pass a lazy lrclib_getter callable")
            return [{'text': 'x', 'startTimeMs': 0, 'endTimeMs': 1, 'words': []}], "Spicy (test)"

        orig = (L.fetch_lrclib, L.resolve_spotify_track_id, L.fetch_spicy_with_id,
                L.get_spicy_api_key, L.CACHE.get_lyrics, L.CACHE.set_lyrics,
                L.get_provider_prefs)
        L.fetch_lrclib, L.resolve_spotify_track_id, L.fetch_spicy_with_id = \
            slow_lrclib, fast_resolve, fake_fetch
        L.get_spicy_api_key = lambda: "sl_pk_test"
        L.CACHE.get_lyrics = lambda *a, **k: None
        L.CACHE.set_lyrics = lambda *a, **k: None
        L.get_provider_prefs = lambda: {
            "order": ["spicy", "lrclib"],
            "enabled": {"spicy": True, "lrclib": True},
        }
        with L._SPICY_COOLDOWN_LOCK:
            orig_cooldown = L._SPICY_COOLDOWN_UNTIL
            L._SPICY_COOLDOWN_UNTIL = 0.0
        t0 = _time.monotonic()
        try:
            lines, source, tid, diag = L.fetch_lyrics('T', 'A', 200_000)
            elapsed = _time.monotonic() - t0
        finally:
            release.set()
            with L._SPICY_COOLDOWN_LOCK:
                L._SPICY_COOLDOWN_UNTIL = orig_cooldown
            (L.fetch_lrclib, L.resolve_spotify_track_id, L.fetch_spicy_with_id,
             L.get_spicy_api_key, L.CACHE.get_lyrics, L.CACHE.set_lyrics,
             L.get_provider_prefs) = orig

        self.assertEqual(source, "Spicy (test)")
        self.assertEqual(fetch_calls, [("tid_123", None, True)])
        self.assertLess(elapsed, 1.5, f"Spicy waited on slow LRCLIB ({elapsed:.2f}s)")

    def test_lazy_lrclib_getter_called_only_for_flat_syllables_without_text(self):
        import types
        import core.lyrics as L

        def make_resp(body_dict):
            return types.SimpleNamespace(
                status_code=200,
                headers={},
                json=lambda: {"Body": body_dict},
            )

        modern_body = {
            "Type": "Syllable",
            "Source": "spicy_lyrics",
            "Content": [{
                "Type": "Vocal",
                "Lead": {
                    "StartTime": 1.0,
                    "EndTime": 2.0,
                    "Words": [{"Text": "Hello", "StartTime": 1.0, "EndTime": 2.0}],
                },
            }],
        }
        static_body = {
            "Type": "Static",
            "Source": "spicy_lyrics",
            "Content": [{"Text": "Static line"}],
        }
        flat_with_text = {
            "Type": "Syllable",
            "Source": "spicy_lyrics",
            "Content": [{
                "Text": "Own text",
                "Syllables": [{"Text": "Own", "StartTime": 1.0, "EndTime": 1.5}],
            }],
        }
        flat_without_text = {
            "Type": "Syllable",
            "Source": "spicy_lyrics",
            "Content": [{
                "Syllables": [{"Text": "Hel", "StartTime": 1.0, "EndTime": 1.3},
                              {"Text": "lo", "StartTime": 1.3, "EndTime": 1.6}],
            }],
        }

        self.assertFalse(L._body_needs_lrclib_ref(modern_body))
        self.assertFalse(L._body_needs_lrclib_ref(static_body))
        self.assertFalse(L._body_needs_lrclib_ref(flat_with_text))
        self.assertTrue(L._body_needs_lrclib_ref(flat_without_text))

        orig_get, orig_key = L.http_get, L.get_spicy_api_key
        L.get_spicy_api_key = lambda: "sl_pk_test"
        with L._SPICY_COOLDOWN_LOCK:
            orig_cooldown = L._SPICY_COOLDOWN_UNTIL
            L._SPICY_COOLDOWN_UNTIL = 0.0
        try:
            getter_calls = 0

            def getter():
                nonlocal getter_calls
                getter_calls += 1
                return []

            # Static / flat-with-text must NOT invoke getter
            L.http_get = lambda *a, **k: make_resp(static_body)
            L.fetch_spicy_with_id("tid_1", lrclib_getter=getter)
            L.http_get = lambda *a, **k: make_resp(flat_with_text)
            L.fetch_spicy_with_id("tid_2", lrclib_getter=getter)
            self.assertEqual(getter_calls, 0)

            # Flat-without-text MUST invoke getter lazily
            L.http_get = lambda *a, **k: make_resp(flat_without_text)
            L.fetch_spicy_with_id("tid_3", lrclib_getter=getter)
            self.assertEqual(getter_calls, 1)
        finally:
            L.http_get, L.get_spicy_api_key = orig_get, orig_key
            with L._SPICY_COOLDOWN_LOCK:
                L._SPICY_COOLDOWN_UNTIL = orig_cooldown


class LyricsCacheKeyTest(unittest.TestCase):
    def test_duration_bucket_disambiguates_same_title(self):
        self.assertNotEqual(
            _lyrics_cache_key("Song", "Artist", 200_000),
            _lyrics_cache_key("Song", "Artist", 360_000),
        )

    def test_key_is_lowercased_and_omits_unknown_duration(self):
        self.assertEqual(_lyrics_cache_key("Song", "Artist"), "song___artist")
        self.assertEqual(_lyrics_cache_key("Song", "Artist", 0), "song___artist")
        self.assertEqual(_lyrics_cache_key("Song", "Artist", 205_000), "song___artist___205s")

    def test_album_disambiguates_same_title_and_artist(self):
        self.assertNotEqual(
            _lyrics_cache_key("Song", "Artist", 200_000, "Album A"),
            _lyrics_cache_key("Song", "Artist", 200_000, "Album B"),
        )

    def test_no_album_keeps_legacy_key_shape(self):
        # Existing cache entries must stay reachable: album is folded in only
        # when present.
        self.assertEqual(
            _lyrics_cache_key("Song", "Artist", 200_000, None),
            "song___artist___200s",
        )
        self.assertEqual(
            _lyrics_cache_key("Song", "Artist", 200_000, ""),
            "song___artist___200s",
        )


class AlbumAwareLookupTest(unittest.TestCase):
    def test_album_scoped_search_attempted_first(self):
        import core.lyrics as L

        calls = []

        def fake_get(url, **kwargs):
            calls.append((url, kwargs.get("params", {})))
            if "api/search" in url:
                return SimpleNamespace(status_code=200, json=lambda: [
                    {"trackName": "Song", "syncedLyrics": "[00:01.00]hello"}])
            return SimpleNamespace(status_code=404, json=lambda: {})

        orig = L.http_get
        L.http_get = fake_get
        try:
            lines = L.fetch_lrclib("Song", "Artist", 200_000, album="Album A")
        finally:
            L.http_get = orig

        self.assertEqual(len(lines), 1)
        searches = [p for u, p in calls if "api/search" in u]
        self.assertEqual(searches[0].get("album_name"), "Album A")
        # A successful album-scoped search returns immediately: the plain
        # search is a fallback for the MISS case, not a second always-on call.
        self.assertEqual(len(searches), 1)

    def test_plain_search_fires_when_album_scoped_misses(self):
        import core.lyrics as L

        calls = []

        def fake_get(url, **kwargs):
            calls.append((url, kwargs.get("params", {})))
            if "api/search" in url:
                if "album_name" in kwargs.get("params", {}):
                    return SimpleNamespace(status_code=200, json=lambda: [])  # album miss
                return SimpleNamespace(status_code=200, json=lambda: [
                    {"trackName": "Song", "syncedLyrics": "[00:01.00]hello"}])
            return SimpleNamespace(status_code=404, json=lambda: {})

        orig = L.http_get
        L.http_get = fake_get
        try:
            lines = L.fetch_lrclib("Song", "Artist", 200_000, album="Album A")
        finally:
            L.http_get = orig

        self.assertEqual(len(lines), 1)
        searches = [p for u, p in calls if "api/search" in u]
        self.assertEqual(len(searches), 2)
        self.assertIn("album_name", searches[0])
        self.assertNotIn("album_name", searches[1])

    def test_fetch_lyrics_forwards_album(self):
        import core.lyrics as L
        seen = {}

        orig = (L.CACHE.get_lyrics, L.fetch_lrclib, L.fetch_spicy_with_id)
        L.CACHE.get_lyrics = lambda *a, **k: None

        def fake_lrclib(t, a, d=None, album=None):
            seen["album"] = album
            return [{"text": "x", "startTimeMs": 0, "endTimeMs": 1, "words": []}]

        L.fetch_lrclib = fake_lrclib
        L.fetch_spicy_with_id = lambda tid, lrclib_lines=None: ([], None)
        try:
            L.fetch_lyrics("Song", "Artist", 200_000, album="Album A")
        finally:
            (L.CACHE.get_lyrics, L.fetch_lrclib, L.fetch_spicy_with_id) = orig

        self.assertEqual(seen["album"], "Album A")


class LocalTtmlPipelineTest(unittest.TestCase):
    """
    A local .ttml file outranks every online source AND the disk cache.

    It is the one lyric source the user put there on purpose, so the pipeline
    must reach it before it spends a network round trip — and must not read or
    write the lyrics cache on the way, because the file itself stays the source
    of truth and can be edited between plays.
    """

    LOCAL_LINES = [{
        "startTimeMs": 1000, "endTimeMs": 3000, "text": "Gold jewelry",
        "isBackground": False,
        "words": [{"text": "Gold", "startTimeMs": 1000, "endTimeMs": 2000,
                   "syllables": [{"text": "Gold", "startTimeMs": 1000,
                                  "endTimeMs": 2000, "isExtended": False}]}],
    }]

    def setUp(self):
        import core.lyrics as L
        self.L = L
        self.originals = {
            "library": L.TTML_LIBRARY,
            "get_lyrics": L.CACHE.get_lyrics,
            "set_lyrics": L.CACHE.set_lyrics,
            "fetch_lrclib": L.fetch_lrclib,
            "fetch_spicy": L.fetch_spicy_with_id,
            "resolve": L.resolve_spotify_track_id,
        }
        self.network_calls = []

        def _network_used(*a, **k):
            self.network_calls.append(a)
            return []

        self.network_calls.clear()
        L.fetch_lrclib = _network_used
        L.resolve_spotify_track_id = lambda *a, **k: ""
        L.fetch_spicy_with_id = lambda *a, **k: ([], None)
        self._prefs_patch = mock.patch.object(
            L,
            "get_provider_prefs",
            return_value={
                "order": ["spicy", "lrclib"],
                "enabled": {
                    "spicy": True,
                    "binilyrics": False,
                    "better_lyrics": False,
                    "unison": False,
                    "better_lyrics_portato": False,
                    "amll": False,
                    "netease_yrc": False,
                    "qq_qrc": False,
                    "lrclib": True,
                },
                "preferred": "",
            },
        )
        self._prefs_patch.start()

    def tearDown(self):
        self._prefs_patch.stop()
        L = self.L
        L.TTML_LIBRARY = self.originals["library"]
        L.CACHE.get_lyrics = self.originals["get_lyrics"]
        L.CACHE.set_lyrics = self.originals["set_lyrics"]
        L.fetch_lrclib = self.originals["fetch_lrclib"]
        L.fetch_spicy_with_id = self.originals["fetch_spicy"]
        L.resolve_spotify_track_id = self.originals["resolve"]

    def _library(self, result, calls=None):
        class FakeLibrary:
            directory = "ttml"

            def resolve(self, title, artist, album=None, duration_ms=None):
                if calls is not None:
                    calls.append((title, artist, album, duration_ms))
                return result

        self.L.TTML_LIBRARY = FakeLibrary()

    def test_a_bound_file_is_returned_with_its_own_diagnostics(self):
        calls = []
        self._library({"kind": "bound", "file": "ode.ttml", "name": "ode.ttml",
                       "lines": self.LOCAL_LINES}, calls)
        self.L.CACHE.get_lyrics = lambda *a, **k: self.fail("cache read for a local file")
        self.L.CACHE.set_lyrics = lambda *a, **k: self.fail("cache write for a local file")

        lines, source, track_id, diag = self.L.fetch_lyrics("Ode To The Mets", "The Strokes", 200_000)

        self.assertEqual(lines, self.LOCAL_LINES)
        self.assertEqual(source, "Local TTML (ode.ttml)")
        self.assertIsNone(track_id)
        self.assertEqual(diag["cache"], "local")
        self.assertEqual(diag["source"], "Local TTML (ode.ttml)")
        self.assertEqual(diag["ttml"], "ode.ttml")
        self.assertEqual(diag["ttml_match"], "bound")
        self.assertEqual(diag["timing"], "Syllable")
        self.assertEqual(self.network_calls, [])
        # The library is asked about the CLEANED metadata the rest of the
        # pipeline searches with, not the raw broadcast title.
        self.assertEqual(calls, [("Ode To The Mets", "The Strokes", None, 200_000)])

    def test_a_local_file_beats_an_already_cached_payload(self):
        self._library({"kind": "match", "file": "ode.ttml", "name": "ode.ttml",
                       "lines": self.LOCAL_LINES})
        self.L.CACHE.get_lyrics = lambda *a, **k: {
            "source": "Spicy (Apple Music)",
            "lines": [{"text": "stale", "startTimeMs": 1, "endTimeMs": 2, "words": []}],
        }
        self.L.CACHE.set_lyrics = lambda *a, **k: None

        lines, source, _tid, diag = self.L.fetch_lyrics("Ode To The Mets", "The Strokes", 200_000)

        self.assertEqual(lines, self.LOCAL_LINES)
        self.assertEqual(diag["ttml_match"], "match")

    def test_without_a_local_file_the_pipeline_runs_as_before(self):
        self._library(None)
        self.L.CACHE.get_lyrics = lambda *a, **k: None
        self.L.CACHE.set_lyrics = lambda *a, **k: None

        lines, source, _tid, diag = self.L.fetch_lyrics("Ode To The Mets", "The Strokes", 200_000)

        self.assertEqual(source, "None")
        self.assertEqual(diag["cache"], "miss")
        self.assertEqual(diag["ttml"], "")
        self.assertNotEqual(self.network_calls, [])

    def test_a_broken_library_never_costs_the_user_their_lyrics(self):
        class Exploding:
            directory = "ttml"

            def resolve(self, *a, **k):
                raise OSError("library on a disconnected drive")

        self.L.TTML_LIBRARY = Exploding()
        self.L.CACHE.get_lyrics = lambda *a, **k: None
        self.L.CACHE.set_lyrics = lambda *a, **k: None

        lines, source, _tid, diag = self.L.fetch_lyrics("Ode To The Mets", "The Strokes", 200_000)

        self.assertEqual(lines, [])
        self.assertEqual(diag["cache"], "miss")

    def test_an_unusable_local_payload_is_ignored(self):
        self._library({"kind": "bound", "file": "empty.ttml", "name": "empty.ttml",
                       "lines": []})
        self.L.CACHE.get_lyrics = lambda *a, **k: None
        self.L.CACHE.set_lyrics = lambda *a, **k: None
        _lines, source, _tid, diag = self.L.fetch_lyrics("Song", "Artist", 200_000)
        self.assertEqual(diag["cache"], "miss")
        self.assertNotIn("Local TTML", source)


class SpicySkipReasonTest(unittest.TestCase):
    """
    The resolve report has to say WHY syllable-synced lyrics were skipped.

    Three different failures look identical in the overlay, which shows line
    timing either way: a key the user has not added, a resolver that stopped
    resolving, and a song Spicy has no lyric for. That is how a released build
    could fall back to LRCLIB for every single track while the settings card
    still said the key was set, so each reason is named in the report.
    """

    def setUp(self):
        import core.lyrics as L
        self.L = L
        self.originals = {
            "library": L.TTML_LIBRARY,
            "get_lyrics": L.CACHE.get_lyrics,
            "set_lyrics": L.CACHE.set_lyrics,
            "fetch_lrclib": L.fetch_lrclib,
            "fetch_spicy": L.fetch_spicy_with_id,
            "resolve": L.resolve_spotify_track_id,
            "key": L.get_spicy_api_key,
        }
        # The local library and the cache are out of the way: this is about the
        # online pipeline's report, not about which source won.
        L.TTML_LIBRARY = SimpleNamespace(resolve=lambda *a, **k: None)
        L.CACHE.get_lyrics = lambda *a, **k: None
        L.CACHE.set_lyrics = lambda *a, **k: None
        L.fetch_lrclib = lambda *a, **k: [
            {"text": "line", "startTimeMs": 1, "endTimeMs": 2, "words": []}]

    def tearDown(self):
        L = self.L
        L.TTML_LIBRARY = self.originals["library"]
        L.CACHE.get_lyrics = self.originals["get_lyrics"]
        L.CACHE.set_lyrics = self.originals["set_lyrics"]
        L.fetch_lrclib = self.originals["fetch_lrclib"]
        L.fetch_spicy_with_id = self.originals["fetch_spicy"]
        L.resolve_spotify_track_id = self.originals["resolve"]
        L.get_spicy_api_key = self.originals["key"]

    def _pipeline(self, *, key, track_id, spicy):
        self.L.get_spicy_api_key = lambda: key
        self.L.resolve_spotify_track_id = lambda *a, **k: track_id
        self.L.fetch_spicy_with_id = lambda *a, **k: spicy
        return self.L.fetch_lyrics("Song", "Artist", 200_000)

    def test_missing_key_is_named(self):
        _lines, source, _tid, diag = self._pipeline(key="", track_id="tid", spicy=([], None))
        self.assertEqual(source, "LRCLIB")
        self.assertEqual(diag["resolve"], "no-key")

    def test_unresolved_track_id_is_named(self):
        """The case a released exe hit for every track: key fine, no id found."""
        _lines, source, _tid, diag = self._pipeline(key="sl_sk_x", track_id=None, spicy=([], None))
        self.assertEqual(source, "LRCLIB")
        self.assertEqual(diag["resolve"], "no-track-id")

    def test_a_track_spicy_has_no_lyric_for_is_named(self):
        _lines, source, _tid, diag = self._pipeline(key="sl_sk_x", track_id="tid", spicy=([], None))
        self.assertEqual(source, "LRCLIB")
        self.assertEqual(diag["resolve"], "no-lyrics")

    def test_a_spicy_hit_names_no_reason_and_forwards_the_track_length(self):
        seen = {}
        self.L.get_spicy_api_key = lambda: "sl_sk_x"

        def fake_resolve(title, artist, album=None, duration_ms=None):
            seen["duration_ms"] = duration_ms
            return "tid"

        self.L.resolve_spotify_track_id = fake_resolve
        self.L.fetch_spicy_with_id = lambda *a, **k: (
            [{"text": "x", "startTimeMs": 1, "endTimeMs": 2, "words": []}],
            "Spicy (Apple Music)")

        _lines, source, _tid, diag = self.L.fetch_lyrics("Song", "Artist", 200_000)

        self.assertEqual(source, "Spicy (Apple Music)")
        self.assertEqual(diag["resolve"], "")
        # The tie-break between Spotify's search hits needs the playing length.
        self.assertEqual(seen["duration_ms"], 200_000)

    def test_the_report_defaults_to_naming_no_reason(self):
        self.assertEqual(_build_diagnostics("LRCLIB", "hit", [])["resolve"], "")
        self.assertEqual(
            _build_diagnostics("LRCLIB", "hit", [], resolve="no-track-id")["resolve"],
            "no-track-id")


class MetadataSourceDiagnosticsTest(unittest.TestCase):
    def test_album_and_metadata_surface(self):
        diag = _build_diagnostics("LRCLIB", "miss", [], 0, None,
                                  album="MAYHEM", metadata_source="filename")
        self.assertEqual(diag["album"], "MAYHEM")
        self.assertEqual(diag["metadata"], "filename")

    def test_defaults_keep_legacy_shape(self):
        diag = _build_diagnostics("LRCLIB", "hit", [])
        self.assertEqual(diag["album"], "")
        self.assertEqual(diag["metadata"], "smtc")


class AttributionTest(unittest.TestCase):
    def test_clean_user_credit_formatting(self):
        from core.lyrics import _clean_user_credit
        user = _clean_user_credit({
            "id": "123456",
            "username": "kevin",
            "avatar": "https://cdn.discordapp.com/avatars/123/abc.png",
            "hasProfileBanner": True
        })
        self.assertEqual(user["id"], "123456")
        self.assertEqual(user["username"], "kevin")
        self.assertEqual(user["url"], "https://spicylyrics.org/uid/123456")
        self.assertTrue(user["hasProfileBanner"])

    def test_clean_user_credit_explicit_url(self):
        from core.lyrics import _clean_user_credit
        user = _clean_user_credit({
            "id": "789",
            "username": "maker_user",
            "url": "https://spicylyrics.org/uid/custom"
        })
        self.assertEqual(user["url"], "https://spicylyrics.org/uid/custom")

    def test_clean_user_credit_invalid(self):
        from core.lyrics import _clean_user_credit
        self.assertIsNone(_clean_user_credit(None))
        self.assertIsNone(_clean_user_credit({}))
        self.assertIsNone(_clean_user_credit("not a dict"))

    def test_fallback_attributions(self):
        from core.lyrics import _build_fallback_attribution
        lrclib_attr = _build_fallback_attribution("LRCLIB")
        self.assertEqual(lrclib_attr["provider"], "lrclib")
        self.assertEqual(lrclib_attr["provider_label"], "LRCLIB")

        apple_attr = _build_fallback_attribution("Spicy (Apple Music)")
        self.assertEqual(apple_attr["provider"], "apple_music")
        self.assertEqual(apple_attr["provider_label"], "Apple Music")

        spotify_attr = _build_fallback_attribution("Spicy (Spotify)")
        self.assertEqual(spotify_attr["provider"], "spotify")
        self.assertEqual(spotify_attr["provider_label"], "Spotify")

        community_attr = _build_fallback_attribution("Spicy (spicy_lyrics)")
        self.assertEqual(community_attr["provider"], "community")
        self.assertEqual(community_attr["provider_label"], "Spicy Lyrics")

        # Section 6: provider is SpicyLyrics
        spicy_attr = _build_fallback_attribution("spicy_lyrics")
        self.assertEqual(spicy_attr["provider"], "community")
        self.assertEqual(spicy_attr["provider_label"], "Spicy Lyrics")

        # Section 6: missing, None, or empty source must be "Unknown" (never "Apple Music")
        empty_attr = _build_fallback_attribution("")
        self.assertEqual(empty_attr["provider_label"], "Unknown")
        self.assertEqual(empty_attr["raw_source"], "Unknown")

        none_attr = _build_fallback_attribution(None)
        self.assertEqual(none_attr["provider_label"], "Unknown")
        self.assertEqual(none_attr["raw_source"], "Unknown")

        spicy_unknown_attr = _build_fallback_attribution("Spicy (Unknown)")
        self.assertEqual(spicy_unknown_attr["provider_label"], "Unknown")
        self.assertEqual(spicy_unknown_attr["raw_source"], "Unknown")

        spicy_empty_attr = _build_fallback_attribution("Spicy ()")
        self.assertEqual(spicy_empty_attr["provider_label"], "Unknown")
        self.assertEqual(spicy_empty_attr["raw_source"], "Unknown")

    def test_fetch_spicy_raw_payload_attribution(self):
        import core.lyrics as L
        from types import SimpleNamespace

        orig_key = L.get_spicy_api_key
        orig_get = L.http_get
        L.get_spicy_api_key = lambda: "test_key"

        sample_body = {
            "Content": [{
                "StartTime": 1000, "EndTime": 3000,
                "Syllables": [{"Text": "word", "StartTime": 1000, "EndTime": 2000}]
            }]
        }

        try:
            # 1. Missing source (None or omitted) -> Unknown (never Apple Music)
            L.http_get = lambda *a, **k: SimpleNamespace(status_code=200, json=lambda: {"Body": sample_body})
            lines, source_label, attr = L.fetch_spicy_with_id("test_id")
            self.assertEqual(attr["provider_label"], "Unknown")
            self.assertEqual(attr["raw_source"], "Unknown")
            self.assertEqual(attr["provider"], "unknown")
            self.assertNotEqual(attr["provider_label"], "Apple Music")

            # 2. Empty source -> Unknown
            empty_body = dict(sample_body, source="")
            L.http_get = lambda *a, **k: SimpleNamespace(status_code=200, json=lambda: {"Body": empty_body})
            lines, source_label, attr = L.fetch_spicy_with_id("test_id")
            self.assertEqual(attr["provider_label"], "Unknown")
            self.assertEqual(attr["raw_source"], "Unknown")

            # 3. spicy_lyrics -> Spicy Lyrics with maker/uploader intact
            spicy_body = dict(sample_body, source="spicy_lyrics", UploadAttribution={
                "Maker": {"id": "m1", "username": "maker_one"},
                "Uploader": {"id": "u1", "username": "uploader_one"}
            })
            L.http_get = lambda *a, **k: SimpleNamespace(status_code=200, json=lambda: {"Body": spicy_body})
            lines, source_label, attr = L.fetch_spicy_with_id("test_id")
            self.assertEqual(attr["provider_label"], "Spicy Lyrics")
            self.assertEqual(attr["raw_source"], "spicy_lyrics")
            self.assertIsNotNone(attr["maker"])
            self.assertEqual(attr["maker"]["username"], "maker_one")
            self.assertEqual(attr["maker"]["url"], "https://spicylyrics.org/uid/m1")
            self.assertIsNotNone(attr["uploader"])
            self.assertEqual(attr["uploader"]["username"], "uploader_one")
            self.assertEqual(attr["uploader"]["url"], "https://spicylyrics.org/uid/u1")

            # 4. Non-community / unknown sources must never attach UploadAttribution
            apple_body = dict(sample_body, source="apple_music", UploadAttribution={
                "Maker": {"id": "m1", "username": "maker_one"},
                "Uploader": {"id": "u1", "username": "uploader_one"},
            })
            L.http_get = lambda *a, **k: SimpleNamespace(status_code=200, json=lambda: {"Body": apple_body})
            _, _, apple_attr = L.fetch_spicy_with_id("test_id")
            self.assertEqual(apple_attr["provider"], "apple_music")
            self.assertIsNone(apple_attr["maker"])
            self.assertIsNone(apple_attr["uploader"])

            unk_body = dict(sample_body, source="", UploadAttribution={
                "Maker": {"id": "m1", "username": "maker_one"},
            })
            L.http_get = lambda *a, **k: SimpleNamespace(status_code=200, json=lambda: {"Body": unk_body})
            _, _, unk_attr = L.fetch_spicy_with_id("test_id")
            self.assertEqual(unk_attr["provider"], "unknown")
            self.assertIsNone(unk_attr["maker"])
            self.assertIsNone(unk_attr["uploader"])
        finally:
            L.get_spicy_api_key = orig_key
            L.http_get = orig_get

    def test_403_policy_codes_map_to_specific_resolve_notes(self):
        import core.lyrics as L
        from types import SimpleNamespace

        orig = (
            L.TTML_LIBRARY,
            L.CACHE.get_lyrics,
            L.CACHE.set_lyrics,
            L.fetch_lrclib,
            L.resolve_spotify_track_id,
            L.get_spicy_api_key,
            L.http_get,
        )
        L.TTML_LIBRARY = SimpleNamespace(resolve=lambda *a, **k: None)
        L.CACHE.get_lyrics = lambda *a, **k: None
        L.CACHE.set_lyrics = lambda *a, **k: None
        L.fetch_lrclib = lambda *a, **k: [{"text": "line", "startTimeMs": 1, "endTimeMs": 2, "words": []}]
        L.resolve_spotify_track_id = lambda *a, **k: "tid_123"
        L.get_spicy_api_key = lambda: "sl_pk_policy_test"

        try:
            for code, expected_note in (
                ("sdk_only", "key-sdk-only"),
                ("approved_only", "key-not-approved"),
                ("not_approved", "key-not-approved"),
                ("key_refused", "key-refused"),
            ):
                L.http_get = lambda *a, _c=code, **k: SimpleNamespace(
                    status_code=403,
                    json=lambda: {"Body": {"error": _c, "message": "Denied"}},
                )
                _, source, _, diag = L.fetch_lyrics("Song", "Artist", 200_000)
                self.assertEqual(source, "LRCLIB")
                self.assertEqual(diag["resolve"], expected_note)

            # A subsequent 404 clears the prior auth rejection state
            L.http_get = lambda *a, **k: SimpleNamespace(status_code=404, json=lambda: {})
            _, _, _, diag_404 = L.fetch_lyrics("Song", "Artist", 200_000)
            self.assertEqual(diag_404["resolve"], "no-lyrics")
        finally:
            L._set_last_auth_reject("", None)
            (
                L.TTML_LIBRARY,
                L.CACHE.get_lyrics,
                L.CACHE.set_lyrics,
                L.fetch_lrclib,
                L.resolve_spotify_track_id,
                L.get_spicy_api_key,
                L.http_get,
            ) = orig

    def test_rate_limit_and_503_retry_after_backoff(self):
        import core.lyrics as L
        from types import SimpleNamespace

        orig_key = L.get_spicy_api_key
        orig_get = L.http_get
        calls = []
        L.get_spicy_api_key = lambda: "sl_pk_test_key"

        def mock_get(*a, **k):
            calls.append(a[0])
            return SimpleNamespace(
                status_code=429,
                headers={"Retry-After": "15"},
                json=lambda: {"Body": {"error": "rate_limited", "message": "Slow down"}},
            )

        L.http_get = mock_get
        with L._SPICY_COOLDOWN_LOCK:
            L._SPICY_COOLDOWN_UNTIL = 0.0
        try:
            lines, src, attr = L.fetch_spicy_with_id("track_1")
            self.assertEqual((lines, src, attr), ([], None, None))
            self.assertEqual(len(calls), 1)
            # Second immediate call must back off without hitting the network
            lines2, src2, attr2 = L.fetch_spicy_with_id("track_2")
            self.assertEqual((lines2, src2, attr2), ([], None, None))
            self.assertEqual(len(calls), 1)
        finally:
            with L._SPICY_COOLDOWN_LOCK:
                L._SPICY_COOLDOWN_UNTIL = 0.0
            L.get_spicy_api_key = orig_key
            L.http_get = orig_get

    def test_static_timing_diagnostics(self):
        from core.lyrics import _build_diagnostics
        diag = _build_diagnostics("Spicy (spicy_lyrics)", "miss", [{"text": "Line 1", "isStatic": True}])
        self.assertEqual(diag["timing"], "Static")

    def test_diagnostics_carries_attribution(self):
        custom_attr = {
            "provider": "community",
            "provider_label": "Spicy Lyrics",
            "raw_source": "spicy_lyrics",
            "songwriters": ["Kevin R. Parker"],
            "maker": {"id": "1", "username": "maker1", "url": "https://spicylyrics.org/uid/1", "avatar": ""},
            "uploader": {"id": "2", "username": "up1", "url": "https://spicylyrics.org/uid/2", "avatar": ""}
        }
        diag = _build_diagnostics("Spicy (spicy_lyrics)", "miss", [], 0, attribution=custom_attr)
        self.assertIn("attribution", diag)
        self.assertEqual(diag["attribution"]["provider_label"], "Spicy Lyrics")
        self.assertEqual(diag["attribution"]["songwriters"], ["Kevin R. Parker"])
        self.assertEqual(diag["attribution"]["maker"]["username"], "maker1")
        self.assertEqual(diag["attribution"]["uploader"]["username"], "up1")

    def test_real_requests_response_429_triggers_cooldown(self):
        import requests
        import core.lyrics as L

        orig_key = L.get_spicy_api_key
        orig_get = L.http_get
        calls = []

        resp_429 = requests.Response()
        resp_429.status_code = 429
        resp_429.headers["Retry-After"] = "12"
        resp_429._content = b'{"Body":{"error":"rate_limited","message":"Slow down"}}'

        def mock_get(*a, **k):
            calls.append(a[0])
            return resp_429

        L.get_spicy_api_key = lambda: "sl_pk_test_key"
        L.http_get = mock_get
        with L._SPICY_COOLDOWN_LOCK:
            L._SPICY_COOLDOWN_UNTIL = 0.0
        try:
            self.assertFalse(bool(resp_429))  # requests.Response.__bool__ is False for >=400
            self.assertEqual(L.fetch_spicy_with_id("track_real_429"), ([], None, None))
            self.assertEqual(len(calls), 1)
            # Cooldown must now be active despite bool(resp_429) == False
            self.assertEqual(L.fetch_spicy_with_id("track_real_next"), ([], None, None))
            self.assertEqual(len(calls), 1)
        finally:
            with L._SPICY_COOLDOWN_LOCK:
                L._SPICY_COOLDOWN_UNTIL = 0.0
            L.get_spicy_api_key = orig_key
            L.http_get = orig_get

    def test_spicy_chain_short_circuits_without_key_or_during_cooldown(self):
        import time as _time
        import core.lyrics as L

        resolve_calls = []
        orig = (L.get_spicy_api_key, L.resolve_spotify_track_id,
                L.fetch_lrclib, L.CACHE.get_lyrics, L.CACHE.set_lyrics)
        with L._SPICY_COOLDOWN_LOCK:
            orig_cooldown = L._SPICY_COOLDOWN_UNTIL

        L.resolve_spotify_track_id = lambda *a, **k: resolve_calls.append((a, k)) or "tid"
        L.fetch_lrclib = lambda *a, **k: []
        L.CACHE.get_lyrics = lambda *a, **k: None
        L.CACHE.set_lyrics = lambda *a, **k: None
        try:
            with mock.patch.object(L.UNISON_PROVIDER, "enabled", return_value=False), \
                 mock.patch.object(L.AMLL_PROVIDER, "enabled", return_value=False), \
                 mock.patch.object(L.NETEASE_YRC_PROVIDER, "enabled", return_value=False), \
                 mock.patch.object(L.MUSIXMATCH_PROVIDER, "enabled", return_value=False):
                # 1) Keyless -> Spicy chain skips Spotify ID resolution
                L.get_spicy_api_key = lambda: ""
                with L._SPICY_COOLDOWN_LOCK:
                    L._SPICY_COOLDOWN_UNTIL = 0.0
                _, _, _, d1 = L.fetch_lyrics("Song Keyless", "Artist", 200_000)
                self.assertEqual(resolve_calls, [])
                self.assertIn("spicy:no-key", d1.get("provider_chain", []))

                # 2) Key present, cooldown active -> Spicy chain skips Spotify ID resolution
                L.get_spicy_api_key = lambda: "sl_pk_test"
                with L._SPICY_COOLDOWN_LOCK:
                    L._SPICY_COOLDOWN_UNTIL = _time.monotonic() + 60.0
                _, _, _, d2 = L.fetch_lyrics("Song Cooldown", "Artist", 200_000)
                self.assertEqual(resolve_calls, [])
                self.assertIn("spicy:cooldown", d2.get("provider_chain", []))
        finally:
            with L._SPICY_COOLDOWN_LOCK:
                L._SPICY_COOLDOWN_UNTIL = orig_cooldown
            (L.get_spicy_api_key, L.resolve_spotify_track_id,
             L.fetch_lrclib, L.CACHE.get_lyrics, L.CACHE.set_lyrics) = orig

    def test_m7_empty_metadata_short_circuits_and_invalid_duration_tolerated(self):
        import core.lyrics as L

        lrclib_calls = []
        orig_lrclib = L.fetch_lrclib
        orig_get = L.http_get
        orig_parse = L.parse_lrc
        L.fetch_lrclib = lambda *a, **k: lrclib_calls.append((a, k)) or []
        try:
            res = L.fetch_lyrics("", "", 120_000)
            self.assertEqual(res[:3], ([], "None", None))
            self.assertEqual(lrclib_calls, [])
        finally:
            L.fetch_lrclib = orig_lrclib

        class _Resp:
            status_code = 200
            def json(self):
                return [{"syncedLyrics": "[00:01.00]Hi", "duration": "bad-float"}]

        L.http_get = lambda *a, **k: _Resp()
        L.parse_lrc = lambda txt: [{"text": "Hi", "startTimeMs": 1000.0, "endTimeMs": 2000.0, "words": []}]
        try:
            lines = L.fetch_lrclib("Song", "Artist", 180_000)
            self.assertEqual(len(lines), 1)
        finally:
            L.http_get = orig_get
            L.parse_lrc = orig_parse


if __name__ == "__main__":
    unittest.main()
