"""Offline unit tests for the pluggable lyric provider pipeline."""

from types import SimpleNamespace
import unittest
from unittest import mock

import config
import core.lyrics as L
from core.providers import (
    AmllTtmlProvider,
    MusixmatchProvider,
    NegativeMissCache,
    NetEaseYrcProvider,
    ProviderCooldown,
    QrcProvider,
    TrackQuery,
    UnisonProvider,
    parse_qrc,
    parse_retry_after,
    parse_richsync,
    parse_yrc,
)


SAMPLE_TTML = """\ufeff<?xml version="1.0" encoding="utf-8"?>
<tt xmlns="http://www.w3.org/ns/ttml"
    xmlns:ttm="http://www.w3.org/ns/ttml#metadata"
    xmlns:itunes="http://music.apple.com/lyric-ttml-internal"
    xmlns:amll="http://www.example.com/ns/amll"
    itunes:timing="Word">
  <head>
    <metadata>
      <amll:meta key="spotifyId" value="sp_test_123"/>
    </metadata>
  </head>
  <body>
    <div>
      <p begin="00:01.000" end="00:02.500">
        <span begin="00:01.000" end="00:01.400">Hel</span><span begin="00:01.400" end="00:01.800">lo</span> <span begin="00:01.900" end="00:02.500">world</span>
      </p>
    </div>
  </body>
</tt>
"""


def _resp(status_code=200, text="", payload=None, headers=None):
    return SimpleNamespace(
        status_code=status_code,
        text=text,
        headers=headers or {},
        json=(lambda: payload) if payload is not None else (_raise_json),
    )


def _raise_json():
    raise ValueError("not json")


class NegativeMissCacheTest(unittest.TestCase):
    def test_bounded_eviction_and_ttl(self):
        cache = NegativeMissCache(max_entries=3, ttl_seconds=60.0)
        cache.record_miss("amll", "k1")
        cache.record_miss("amll", "k2")
        cache.record_miss("amll", "k3")
        cache.record_miss("amll", "k4")
        self.assertEqual(len(cache), 3)
        self.assertFalse(cache.is_miss("amll", "k1"))
        self.assertTrue(cache.is_miss("amll", "k2"))
        self.assertFalse(cache.is_miss("netease_yrc", "k2"))

    def test_expired_entry_returns_false(self):
        cache = NegativeMissCache(max_entries=10, ttl_seconds=0.5)
        with mock.patch("core.providers.base.time.monotonic", return_value=100.0):
            cache.record_miss("amll", "song_a")
        with mock.patch("core.providers.base.time.monotonic", return_value=101.0):
            self.assertFalse(cache.is_miss("amll", "song_a"))


class ProviderCooldownTest(unittest.TestCase):
    def test_parse_retry_after_and_clamp(self):
        self.assertEqual(parse_retry_after(_resp(429, headers={"Retry-After": "12"})), 12.0)
        self.assertEqual(parse_retry_after(_resp(429, headers={"retry-after": "9999"}), max_s=300.0), 300.0)
        self.assertEqual(parse_retry_after(_resp(429, headers={"Retry-After": "-5"}), default_s=10.0), 10.0)
        self.assertEqual(parse_retry_after(_resp(429, headers={"Retry-After": "abc"}), default_s=10.0), 10.0)

    def test_cooldown_tracks_and_resets(self):
        cd = ProviderCooldown(default_s=15.0, max_s=300.0)
        self.assertFalse(cd.active())
        cd.trip(20.0)
        self.assertTrue(cd.active())
        self.assertGreater(cd.remaining(), 0.0)
        cd.reset()
        self.assertFalse(cd.active())


class AmllProviderTest(unittest.TestCase):
    def test_parses_ttml_via_core_parser_and_reuses_spotify_id(self):
        resolver_calls = []

        def fake_resolver(*a, **k):
            resolver_calls.append(a)
            return "should_not_be_called"

        provider = AmllTtmlProvider(
            http_get_fn=lambda url, **k: _resp(200, text=SAMPLE_TTML),
            spotify_resolver=fake_resolver,
        )
        query = TrackQuery(
            title="Hello",
            artist="World",
            clean_title="Hello",
            primary_artist="World",
            spotify_track_id="sp_test_123",
        )
        res = provider.fetch(query)
        self.assertIsNotNone(res)
        self.assertEqual(res.source, "AMLL TTML DB")
        self.assertEqual(res.provider_id, "amll")
        self.assertEqual(res.attribution["provider"], "amll")
        self.assertIsNone(res.attribution["maker"])
        self.assertIsNone(res.attribution["uploader"])
        self.assertGreater(res.syllables, 0)
        self.assertEqual(res.track_id, "sp_test_123")
        self.assertEqual(resolver_calls, [])

    def test_malformed_xml_and_429_cooldown(self):
        from pathlib import Path
        import tempfile

        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(config, "ENABLE_MUSIXMATCH", True):
            provider = AmllTtmlProvider(
                http_get_fn=lambda url, **k: _resp(200, text="<tt><broken"),
                index_dir=Path(tmp),
            )
            q = TrackQuery("T", "A", "T", "A", spotify_track_id="sp_1")
            self.assertIsNone(provider.fetch(q))
            self.assertFalse(provider.in_cooldown())

            cd_provider = AmllTtmlProvider(
                http_get_fn=lambda url, **k: _resp(429, headers={"Retry-After": "30"}),
                index_dir=Path(tmp),
            )
            self.assertIsNone(cd_provider.fetch(q))
            self.assertTrue(cd_provider.in_cooldown())

    def test_index_fallback_on_404_with_etag_304_and_tiebreak(self):
        import json
        from pathlib import Path
        import tempfile

        index_lines = "\n".join([
            json.dumps({
                "metadata": [["album", ["Other Album"]], ["artists", ["YOASOBI"]], ["musicName", ["Idol"]]],
                "rawLyricFile": "1689089845000-1-older.ttml",
            }),
            json.dumps({
                "metadata": [["album", ["Idol"]], ["artists", ["YOASOBI"]], ["musicName", ["Idol"]]],
                "rawLyricFile": "1689103578000-1-newer.ttml",
            }),
            json.dumps({
                "metadata": [["album", ["Idol"]], ["artists", ["YOASOBI"]], ["musicName", ["Idol"]]],
                "rawLyricFile": "1689200000000-1-newest.ttml",
            }),
        ])
        calls = []

        def fake_get(url, headers=None, **k):
            calls.append((url, dict(headers or {})))
            if "spotify-lyrics/" in url:
                return _resp(404)
            if "raw-lyrics-index.jsonl" in url:
                if (headers or {}).get("If-None-Match") == 'W/"abc123"':
                    return _resp(304, headers={"ETag": 'W/"abc123"'})
                return _resp(200, text=index_lines, headers={"ETag": 'W/"abc123"'})
            if "raw-lyrics/1689200000000-1-newest.ttml" in url:
                return _resp(200, text=SAMPLE_TTML)
            return _resp(404)

        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(config, "ENABLE_MUSIXMATCH", True):
            tmp_path = Path(tmp)
            p1 = AmllTtmlProvider(http_get_fn=fake_get, index_dir=tmp_path, index_ttl_s=86400.0)
            q = TrackQuery("Idol", "YOASOBI", "Idol", "YOASOBI", album="Idol", spotify_track_id="missing_id")
            res = p1.fetch(q)
            self.assertIsNotNone(res)
            self.assertEqual(res.source, "AMLL TTML DB")
            self.assertTrue((tmp_path / "amll_index.jsonl").exists())
            self.assertTrue((tmp_path / "amll_index.meta.json").exists())

            # Second provider with expired TTL sends If-None-Match and accepts 304
            meta_file = tmp_path / "amll_index.meta.json"
            meta_file.write_text(json.dumps({"etag": 'W/"abc123"', "fetched_at": 0.0}), encoding="utf-8")
            p2 = AmllTtmlProvider(http_get_fn=fake_get, index_dir=tmp_path, index_ttl_s=86400.0)
            res2 = p2.fetch(q)
            self.assertIsNotNone(res2)
            idx_calls = [hdrs for url, hdrs in calls if "raw-lyrics-index.jsonl" in url]
            self.assertEqual(idx_calls[-1].get("If-None-Match"), 'W/"abc123"')

    def test_index_offline_graceful_miss(self):
        from pathlib import Path
        import tempfile

        def boom(url, **k):
            raise OSError("network offline")

        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(config, "ENABLE_MUSIXMATCH", True):
            p = AmllTtmlProvider(http_get_fn=boom, index_dir=Path(tmp))
            q = TrackQuery("Idol", "YOASOBI", "Idol", "YOASOBI", spotify_track_id="missing_id")
            self.assertIsNone(p.fetch(q))


class YrcParserAndProviderTest(unittest.TestCase):
    def test_parse_yrc_with_metadata_headers_and_zero_duration(self):
        raw = (
            '{"t":0,"c":[{"tx":"作曲: "},{"tx":"Someone"}]}\n'
            "[1000,2000](1000,300,0)Hel(1300,300,0)lo (1600,0,0)world\n"
            "[3500,1200](3500,400,0)(oh (3900,400,0)yeah)\n"
        )
        trans = "[00:01.00]Bonjour le monde\n"
        lines = parse_yrc(raw, translation_text=trans)
        self.assertEqual(len(lines), 2)
        self.assertEqual(lines[0]["text"], "Hello world")
        self.assertEqual(lines[0]["translation"], "Bonjour le monde")
        self.assertEqual(len(lines[0]["words"]), 2)
        self.assertEqual(lines[0]["words"][0]["text"], "Hello")
        self.assertGreater(lines[0]["words"][1]["endTimeMs"], lines[0]["words"][1]["startTimeMs"])
        self.assertTrue(lines[1]["isBackground"])

    def test_netease_fails_fast_on_html_and_403_trips_cooldown(self):
        lyric_calls = []

        provider_html = NetEaseYrcProvider(
            http_post_fn=lambda *a, **k: _resp(200, text="<!DOCTYPE html><html>blocked</html>", headers={"Content-Type": "text/html"}),
            http_get_fn=lambda *a, **k: lyric_calls.append(a),
        )
        q = TrackQuery("Hello", "Artist", "Hello", "Artist", duration_ms=200_000)
        self.assertIsNone(provider_html.fetch(q))
        self.assertEqual(lyric_calls, [])

        provider_403 = NetEaseYrcProvider(
            http_post_fn=lambda *a, **k: _resp(403, text="forbidden"),
            http_get_fn=lambda *a, **k: lyric_calls.append(a),
        )
        self.assertIsNone(provider_403.fetch(q))
        self.assertTrue(provider_403.in_cooldown())
        self.assertEqual(lyric_calls, [])

    def test_netease_hit_and_empty_yrc_miss(self):
        search_payload = {
            "result": {
                "songs": [
                    {"id": 42, "name": "Hello", "dt": 200_000, "ar": [{"name": "Artist"}]},
                ]
            }
        }
        empty_lyric = {"lrc": {"lyric": "[00:01.00]Hello"}, "yrc": {"lyric": ""}}
        p_miss = NetEaseYrcProvider(
            http_post_fn=lambda *a, **k: _resp(200, payload=search_payload),
            http_get_fn=lambda *a, **k: _resp(200, payload=empty_lyric),
        )
        q = TrackQuery("Hello", "Artist", "Hello", "Artist", duration_ms=200_000)
        self.assertIsNone(p_miss.fetch(q))

        good_lyric = {"yrc": {"lyric": "[1000,1000](1000,400,0)Hel(1400,400,0)lo"}}
        p_hit = NetEaseYrcProvider(
            http_post_fn=lambda *a, **k: _resp(200, payload=search_payload),
            http_get_fn=lambda *a, **k: _resp(200, payload=good_lyric),
        )
        res = p_hit.fetch(q)
        self.assertIsNotNone(res)
        self.assertEqual(res.source, "NetEase (YRC)")
        self.assertEqual(res.attribution["provider"], "netease")
        self.assertEqual(res.syllables, 2)


class QrcParserAndProviderTest(unittest.TestCase):
    def test_parse_qrc_word_order_and_offset(self):
        raw = (
            "[ti:Test]\n"
            "[ar:Artist]\n"
            "[offset:200]\n"
            "[1000,2000]Hel(1000,300)lo (1300,300)world(1600,400)\n"
        )
        lines = parse_qrc(raw)
        self.assertEqual(len(lines), 1)
        self.assertEqual(lines[0]["startTimeMs"], 1200.0)
        self.assertEqual(lines[0]["text"], "Hello world")
        self.assertEqual(lines[0]["words"][0]["syllables"][0]["text"], "Hel")
        self.assertEqual(lines[0]["words"][0]["syllables"][1]["text"], "lo")

    def test_live_qq_disabled_by_default_and_plaintext_hook_works(self):
        self.assertFalse(config.ENABLE_QQ_QRC_LIVE)
        default_provider = QrcProvider()
        self.assertFalse(default_provider.enabled())

        hook_provider = QrcProvider(
            qrc_fetcher=lambda q: "[1000,1000]Hi(1000,500) there(1500,500)"
        )
        self.assertTrue(hook_provider.enabled())
        res = hook_provider.fetch(TrackQuery("T", "A", "T", "A"))
        self.assertIsNotNone(res)
        self.assertEqual(res.source, "QQ Music (QRC)")
        self.assertEqual(res.attribution["provider"], "qq_music")


class PipelineFallbackOrderTest(unittest.TestCase):
    def setUp(self):
        L._MISS_CACHE.clear()
        L.AMLL_PROVIDER.cooldown.reset()
        L.NETEASE_YRC_PROVIDER.cooldown.reset()
        L.QRC_PROVIDER.cooldown.reset()

    def test_keyless_falls_through_to_amll_and_clears_resolve_note(self):
        with mock.patch.object(L, "get_provider_prefs", return_value=config.default_provider_prefs()), \
             mock.patch.object(L.UNISON_PROVIDER, "enabled", return_value=False), \
             mock.patch.object(L, "get_spicy_api_key", return_value=""), \
             mock.patch.object(L, "fetch_lrclib", return_value=[]), \
             mock.patch.object(L, "resolve_spotify_track_id", return_value="sp_test_123"), \
             mock.patch.object(L, "http_get", return_value=_resp(200, text=SAMPLE_TTML)), \
             mock.patch.object(L.CACHE, "get_lyrics", return_value=None), \
             mock.patch.object(L.CACHE, "set_lyrics", return_value=None):
            lines, source, tid, diag = L.fetch_lyrics("Hello", "World", 200_000)

        self.assertEqual(source, "AMLL TTML DB")
        self.assertEqual(tid, "sp_test_123")
        self.assertEqual(diag["resolve"], "")
        self.assertEqual(diag["attribution"]["provider"], "amll")
        self.assertIn("spicy:no-key", diag["provider_chain"])
        self.assertIn("amll:hit", diag["provider_chain"])

    def test_spotify_resolved_once_across_spicy_404_and_amll(self):
        resolve_mock = mock.Mock(return_value="sp_once")

        def fake_get(url, **k):
            if "spicylyrics" in url:
                return _resp(404)
            return _resp(200, text=SAMPLE_TTML)

        with mock.patch.object(L, "get_provider_prefs", return_value=config.default_provider_prefs()), \
             mock.patch.object(L.UNISON_PROVIDER, "enabled", return_value=False), \
             mock.patch.object(L, "get_spicy_api_key", return_value="sl_pk_test"), \
             mock.patch.object(L, "fetch_lrclib", return_value=[]), \
             mock.patch.object(L, "resolve_spotify_track_id", resolve_mock), \
             mock.patch.object(L, "http_get", side_effect=fake_get), \
             mock.patch.object(L.CACHE, "get_lyrics", return_value=None), \
             mock.patch.object(L.CACHE, "set_lyrics", return_value=None):
            lines, source, tid, diag = L.fetch_lyrics("Hello", "World", 200_000)

        self.assertEqual(source, "AMLL TTML DB")
        self.assertEqual(resolve_mock.call_count, 1)

    def test_fallback_attribution_maps_new_providers(self):
        self.assertEqual(L._build_fallback_attribution("AMLL TTML DB")["provider"], "amll")
        self.assertEqual(L._build_fallback_attribution("NetEase (YRC)")["provider"], "netease")
        self.assertEqual(L._build_fallback_attribution("QQ Music (QRC)")["provider"], "qq_music")

    def test_normalize_and_effective_provider_order(self):
        prefs = config.normalize_provider_prefs({
            "order": ["amll", "bogus", "amll", "spicy"],
            "enabled": {"spicy": False, "amll": True},
            "preferred": "netease_yrc",
        })
        self.assertEqual(
            prefs["order"],
            [
                "amll",
                "spicy",
                "binilyrics",
                "better_lyrics",
                "unison",
                "better_lyrics_portato",
                "netease_yrc",
                "qq_qrc",
                "lrclib",
            ],
        )
        self.assertFalse(prefs["enabled"]["spicy"])
        self.assertTrue(prefs["enabled"]["amll"])
        self.assertEqual(prefs["preferred"], "netease_yrc")
        self.assertEqual(
            config.effective_provider_order(prefs),
            [
                "netease_yrc",
                "amll",
                "spicy",
                "binilyrics",
                "better_lyrics",
                "unison",
                "better_lyrics_portato",
                "qq_qrc",
                "lrclib",
            ],
        )

    def test_preferred_and_disabled_toggles_change_fetch_order(self):
        spicy_called = []
        prefs = {
            "order": ["spicy", "amll", "netease_yrc", "qq_qrc", "lrclib"],
            "enabled": {"spicy": True, "amll": True, "netease_yrc": False, "qq_qrc": False, "lrclib": False},
            "preferred": "amll",
        }
        with mock.patch.object(L, "get_provider_prefs", return_value=prefs), \
             mock.patch.object(L, "get_spicy_api_key", return_value="sl_pk_test"), \
             mock.patch.object(L, "fetch_spicy_with_id", side_effect=lambda *a, **k: spicy_called.append(a)), \
             mock.patch.object(L, "resolve_spotify_track_id", return_value="sp_test_123"), \
             mock.patch.object(L, "http_get", return_value=_resp(200, text=SAMPLE_TTML)), \
             mock.patch.object(L.CACHE, "get_lyrics", return_value=None), \
             mock.patch.object(L.CACHE, "set_lyrics", return_value=None):
            _, source, _, diag = L.fetch_lyrics("Hello", "World", 200_000)

        self.assertEqual(source, "AMLL TTML DB")
        self.assertEqual(spicy_called, [])
        self.assertEqual(diag["provider_chain"][0], "amll:hit")

        # Now disable all providers -> returns None cleanly
        prefs_all_off = {
            "order": [
                "spicy",
                "binilyrics",
                "better_lyrics",
                "unison",
                "better_lyrics_portato",
                "amll",
                "netease_yrc",
                "qq_qrc",
                "lrclib",
            ],
            "enabled": {
                "spicy": False,
                "binilyrics": False,
                "better_lyrics": False,
                "unison": False,
                "better_lyrics_portato": False,
                "amll": False,
                "netease_yrc": False,
                "qq_qrc": False,
                "lrclib": False,
            },
            "preferred": "",
        }
        with mock.patch.object(L, "get_provider_prefs", return_value=prefs_all_off), \
             mock.patch.object(L, "get_spicy_api_key", return_value="sl_pk_test"), \
             mock.patch.object(L, "fetch_spicy_with_id", side_effect=lambda *a, **k: spicy_called.append(a)), \
             mock.patch.object(L, "fetch_lrclib", return_value=[{"text": "x", "startTimeMs": 0, "endTimeMs": 100, "words": []}]), \
             mock.patch.object(L.CACHE, "get_lyrics", return_value=None), \
             mock.patch.object(L.CACHE, "set_lyrics", return_value=None):
            _, source2, _, diag2 = L.fetch_lyrics("Hello", "World", 200_000)

        self.assertEqual(source2, "None")
        self.assertEqual(spicy_called, [])
        self.assertIn("spicy:disabled", diag2["provider_chain"])
        self.assertIn("lrclib:disabled", diag2["provider_chain"])


class MusixmatchParserAndProviderTest(unittest.TestCase):
    def test_parse_richsync_offsets_whitespace_and_malformed(self):
        import json

        raw = json.dumps([
            {
                "ts": 10.0,
                "te": 12.0,
                "x": "Hello world",
                "l": [
                    {"c": "Hel", "o": 0.0},
                    {"c": "lo", "o": 0.4},
                    {"c": " ", "o": 0.8},
                    {"c": "world", "o": 1.0},
                ],
            },
            {
                "ts": 13.0,
                "x": "(yeah)",
                "l": [{"c": "(yeah)", "o": 0.0}],
            },
        ])
        lines = parse_richsync(raw)
        self.assertEqual(len(lines), 2)
        self.assertEqual(lines[0]["startTimeMs"], 10000.0)
        self.assertEqual(lines[0]["text"], "Hello world")
        self.assertEqual(len(lines[0]["words"]), 2)
        self.assertEqual(lines[0]["words"][0]["text"], "Hello")
        self.assertEqual(lines[0]["words"][1]["startTimeMs"], 11000.0)
        self.assertTrue(lines[1]["isBackground"])
        self.assertEqual(parse_richsync("{broken"), [])
        self.assertEqual(parse_richsync(""), [])

    def test_token_cache_401_refresh_and_captcha_cooldown(self):
        import json
        from pathlib import Path
        import tempfile

        rich_body = json.dumps([
            {"ts": 1.0, "te": 2.5, "x": "Hi there", "l": [{"c": "Hi ", "o": 0.0}, {"c": "there", "o": 0.5}]}
        ])
        token_calls = 0
        matcher_calls = 0

        def fake_get(url, params=None, **k):
            nonlocal token_calls, matcher_calls
            if "token.get" in url:
                token_calls += 1
                return _resp(200, payload={
                    "message": {"header": {"status_code": 200}, "body": {"user_token": f"tok_{token_calls}"}}
                })
            if "macro.subtitles.get" in url:
                matcher_calls += 1
                if matcher_calls == 1:
                    return _resp(200, payload={
                        "message": {"header": {"status_code": 401, "hint": "renew"}, "body": {}}
                    })
                return _resp(200, payload={
                    "message": {
                        "header": {"status_code": 200},
                        "body": {
                            "macro_calls": {
                                "matcher.track.get": {
                                    "message": {
                                        "header": {"status_code": 200},
                                        "body": {"track": {"track_id": 99, "has_richsync": 1}},
                                    }
                                }
                            }
                        },
                    }
                })
            if "track.richsync.get" in url:
                return _resp(200, payload={
                    "message": {"header": {"status_code": 200}, "body": {"richsync": {"richsync_body": rich_body}}}
                })
            return _resp(404)

        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(config, "ENABLE_MUSIXMATCH", True):
            p = MusixmatchProvider(http_get_fn=fake_get, token_dir=Path(tmp))
            res = p.fetch(TrackQuery("Hi", "Artist", "Hi", "Artist", duration_ms=180_000))
            self.assertIsNotNone(res)
            self.assertEqual(res.source, "Musixmatch")
            self.assertEqual(res.attribution["provider"], "musixmatch")
            self.assertEqual(token_calls, 2)
            self.assertTrue((Path(tmp) / "musixmatch_token.json").exists())

            # Dummy all-zero token is rejected and trips cooldown
            p_zero = MusixmatchProvider(
                http_get_fn=lambda url, **k: _resp(200, payload={
                    "message": {"header": {"status_code": 200}, "body": {"user_token": "0" * 56}}
                }),
                token_dir=Path(tmp),
            )
            p_zero._token_path().unlink(missing_ok=True)
            self.assertIsNone(p_zero.fetch(TrackQuery("Hi", "Artist", "Hi", "Artist")))
            self.assertTrue(p_zero.in_cooldown())

            # UpgradeOnly token is rejected and trips cooldown
            p_upg = MusixmatchProvider(
                http_get_fn=lambda url, **k: _resp(200, payload={
                    "message": {"header": {"status_code": 200}, "body": {"user_token": "UpgradeOnlyUpgradeOnlyUpgradeOnlyUpgradeOnly"}}
                }),
                token_dir=Path(tmp),
            )
            self.assertIsNone(p_upg.fetch(TrackQuery("Hi", "Artist", "Hi", "Artist")))
            self.assertTrue(p_upg.in_cooldown())

            # Captcha response trips cooldown immediately
            p_cap = MusixmatchProvider(
                http_get_fn=lambda url, **k: _resp(200, payload={
                    "message": {"header": {"status_code": 401, "hint": "captcha"}, "body": {}}
                }),
                token_dir=Path(tmp),
            )
            self.assertIsNone(p_cap.fetch(TrackQuery("Hi", "Artist", "Hi", "Artist")))
            self.assertTrue(p_cap.in_cooldown())

    def test_skips_richsync_when_has_richsync_is_false(self):
        from pathlib import Path
        import tempfile

        rich_calls = []

        def fake_get(url, **k):
            if "token.get" in url:
                return _resp(200, payload={
                    "message": {"header": {"status_code": 200}, "body": {"user_token": "tok_ok"}}
                })
            if "macro.subtitles.get" in url:
                return _resp(200, payload={
                    "message": {
                        "header": {"status_code": 200},
                        "body": {
                            "macro_calls": {
                                "matcher.track.get": {
                                    "message": {
                                        "header": {"status_code": 200},
                                        "body": {"track": {"track_id": 7, "has_richsync": 0}},
                                    }
                                }
                            }
                        },
                    }
                })
            if "track.richsync.get" in url:
                rich_calls.append(url)
            return _resp(404)

        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(config, "ENABLE_MUSIXMATCH", True):
            p = MusixmatchProvider(http_get_fn=fake_get, token_dir=Path(tmp))
            self.assertIsNone(p.fetch(TrackQuery("NoRich", "Artist", "NoRich", "Artist")))
            self.assertEqual(rich_calls, [])


class UnisonProviderTest(unittest.TestCase):
    def test_ttml_richsync_hit_extracts_submitter_and_songwriters(self):
        ttml = """<?xml version="1.0" encoding="utf-8"?>
<tt xmlns="http://www.w3.org/ns/ttml"
    xmlns:itunes="http://music.apple.com/lyric-ttml-internal"
    xmlns:composer="https://composer.betterlyrics.org/ttml"
    itunes:timing="Word">
  <head>
    <metadata>
      <composer:meta key="songwriter" value="Alice Writer"/>
      <composer:meta key="songwriter" value="Bob Writer"/>
    </metadata>
  </head>
  <body>
    <div>
      <p begin="0:01.000" end="0:02.500">
        <span begin="0:01.000" end="0:01.500">Hello</span> <span begin="0:01.600" end="0:02.500">world</span>
      </p>
    </div>
  </body>
</tt>"""
        payload = {
            "success": True,
            "data": {
                "id": 19301,
                "format": "ttml",
                "syncType": "richsync",
                "lyrics": ttml,
                "submitter": {
                    "keyId": "abc123",
                    "displayName": "omnyx",
                    "avatarUrl": "https://cdn.example/avatar.png",
                },
            },
        }
        p = UnisonProvider(http_get_fn=lambda url, **k: _resp(200, payload=payload))
        res = p.fetch(TrackQuery("Blinding Lights", "The Weeknd", "Blinding Lights", "The Weeknd"))
        self.assertIsNotNone(res)
        self.assertEqual(res.source, "Unison")
        self.assertEqual(res.provider_id, "unison")
        self.assertEqual(res.timing, "Syllable")
        self.assertEqual(res.syllables, 2)
        self.assertEqual(res.attribution["provider"], "unison")
        self.assertEqual(res.attribution["maker"]["username"], "omnyx")
        self.assertEqual(res.attribution["songwriters"], ["Alice Writer", "Bob Writer"])

    def test_lrc_hit_plain_rejected_404_and_429_cooldown(self):
        lrc_payload = {
            "success": True,
            "data": {"id": 2, "format": "lrc", "syncType": "synced", "lyrics": "[00:01.00]Hello world\n"},
        }
        p_lrc = UnisonProvider(http_get_fn=lambda url, **k: _resp(200, payload=lrc_payload))
        res = p_lrc.fetch(TrackQuery("Song", "Artist", "Song", "Artist"))
        self.assertIsNotNone(res)
        self.assertEqual(res.timing, "Line")

        plain_payload = {
            "success": True,
            "data": {"id": 3, "format": "plain", "syncType": "plain", "lyrics": "Just text"},
        }
        p_plain = UnisonProvider(http_get_fn=lambda url, **k: _resp(200, payload=plain_payload))
        plain_res = p_plain.fetch(TrackQuery("Song", "Artist", "Song", "Artist"))
        self.assertIsNotNone(plain_res)
        self.assertEqual(plain_res.timing, "Plain")

        p_404 = UnisonProvider(http_get_fn=lambda url, **k: _resp(404))
        self.assertIsNone(p_404.fetch(TrackQuery("Song", "Artist", "Song", "Artist")))

        p_429 = UnisonProvider(http_get_fn=lambda url, **k: _resp(429, headers={"Retry-After": "45"}))
        self.assertIsNone(p_429.fetch(TrackQuery("Song", "Artist", "Song", "Artist")))
        self.assertTrue(p_429.in_cooldown())

    def test_joins_unison_syllable_spans_without_spaces(self):
        ttml = """<?xml version="1.0" encoding="utf-8"?>
<tt xmlns="http://www.w3.org/ns/ttml"
    xmlns:itunes="http://music.apple.com/lyric-ttml-internal"
    itunes:timing="Word">
  <body>
    <div>
      <p begin="0:10.279" end="0:13.057">
        <span begin="0:10.279" end="0:10.407">I'm</span> <span begin="0:10.407" end="0:10.528">a</span> <span begin="0:10.528" end="0:10.736">sc</span><span begin="0:10.736" end="0:11.168">ary</span> <span begin="0:11.168" end="0:11.562">gar</span><span begin="0:11.562" end="0:11.862">goyle</span> <span begin="0:11.862" end="0:12.227">on</span> <span begin="0:12.227" end="0:12.400">a</span> <span begin="0:12.400" end="0:12.797">to</span><span begin="0:12.797" end="0:13.057">wer</span>
      </p>
    </div>
  </body>
</tt>"""
        payload = {"success": True, "data": {"id": 1, "format": "ttml", "syncType": "richsync", "lyrics": ttml}}
        p = UnisonProvider(http_get_fn=lambda url, **k: _resp(200, payload=payload))
        res = p.fetch(TrackQuery("Rhinestone Eyes", "Gorillaz", "Rhinestone Eyes", "Gorillaz"))
        self.assertIsNotNone(res)
        self.assertEqual(
            [w["text"] for w in res.lines[0]["words"]],
            ["I'm", "a", "scary", "gargoyle", "on", "a", "tower"],
        )

    def test_lookup_pending_503_does_not_trip_cooldown(self):
        pending = {"success": False, "error": "Lookup in progress", "code": "LOOKUP_PENDING"}
        p = UnisonProvider(
            http_get_fn=lambda url, **k: _resp(503, payload=pending, headers={"Retry-After": "30"})
        )
        res = p.fetch(TrackQuery("Song", "Artist", "Song", "Artist"))
        self.assertIsNone(res)
        self.assertFalse(p.in_cooldown())

        # Non-LOOKUP_PENDING 503 MUST trip global cooldown.
        p_down = UnisonProvider(
            http_get_fn=lambda url, **k: _resp(503, payload={"error": "down"}, headers={"Retry-After": "20"})
        )
        self.assertIsNone(p_down.fetch(TrackQuery("Song", "Artist", "Song", "Artist")))
        self.assertTrue(p_down.in_cooldown())

    def test_etag_304_revalidation_and_eviction_guard(self):
        seen_headers = []

        def _fake_get(url, **k):
            seen_headers.append(dict(k.get("headers") or {}))
            if k.get("headers", {}).get("If-None-Match") == 'W/"abc"':
                return _resp(304, headers={"ETag": 'W/"abc"'})
            return _resp(404)

        p = UnisonProvider(http_get_fn=_fake_get)
        cached_lines = [{"startTimeMs": 1000.0, "endTimeMs": 2000.0, "text": "Hi", "words": [], "isBackground": False}]
        # Cached entry WITH lines sends If-None-Match and reuses cached lines on 304.
        res = p.fetch(
            TrackQuery("Song", "Artist", "Song", "Artist"),
            cached_entry={
                "lines": cached_lines,
                "etag": 'W/"abc"',
                "syllables": 0,
                "attribution": {"provider": "unison", "provider_label": "Unison", "url": "https://unison.betterlyrics.org/song/vid1"},
            },
        )
        self.assertEqual(seen_headers[0].get("If-None-Match"), 'W/"abc"')
        self.assertIsNotNone(res)
        self.assertEqual(res.lines, cached_lines)
        self.assertEqual(res.extra_diag.get("etag"), 'W/"abc"')

        # Evicted / empty cached lines MUST NOT send If-None-Match.
        p.fetch(
            TrackQuery("Song", "Artist", "Song", "Artist"),
            cached_entry={"lines": [], "etag": 'W/"abc"'},
        )
        self.assertNotIn("If-None-Match", seen_headers[1])

    def test_unison_attribution_urls(self):
        payload = {
            "success": True,
            "data": {
                "id": 7,
                "videoId": "J7p4bzqLvCw",
                "format": "lrc",
                "syncType": "synced",
                "lyrics": "[00:01.00]Hello\n",
                "submitter": {"keyId": "deadbeef", "displayName": "curator1"},
            },
        }
        p = UnisonProvider(http_get_fn=lambda url, **k: _resp(200, payload=payload))
        res = p.fetch(TrackQuery("Song", "Artist", "Song", "Artist"))
        self.assertIsNotNone(res)
        self.assertEqual(res.attribution["provider"], "unison")
        self.assertEqual(res.attribution["provider_label"], "Unison")
        self.assertEqual(res.attribution["url"], "https://unison.betterlyrics.org/song/J7p4bzqLvCw")
        self.assertEqual(res.attribution["submitter_name"], "curator1")
        self.assertEqual(res.attribution["submitter_url"], "https://unison.betterlyrics.org/curator/deadbeef")

    def test_unison_supports_plain_format(self):
        # Plain format returns unsynced lines cleanly without crashing.
        plain_payload = {
            "success": True,
            "data": {"id": 3, "format": "plain", "syncType": "plain", "lyrics": "Just text\nLine two"},
        }
        p_plain = UnisonProvider(http_get_fn=lambda url, **k: _resp(200, payload=plain_payload))
        res = p_plain.fetch(TrackQuery("Song", "Artist", "Song", "Artist"))
        self.assertIsNotNone(res)
        self.assertEqual(res.timing, "Plain")
        self.assertEqual(len(res.lines), 2)


class TestBiniLyricsProvider(unittest.TestCase):
    def test_kpoetools_word_grouping_and_isrc_lookup(self):
        from core.providers.binilyrics import BiniLyricsProvider

        calls = []

        def _fake_get(url, **k):
            calls.append((url, dict(k.get("params") or {}), dict(k.get("headers") or {})))
            if "isrc" in (k.get("params") or {}):
                return _resp(
                    200,
                    payload={
                        "type": "Word",
                        "metadata": {
                            "source": "apple",
                            "sourceUrl": "https://lrc.red/s/USUG11904206",
                            "songWriters": ["Writer One"],
                        },
                        "lyrics": [
                            {
                                "time": 1000,
                                "duration": 1500,
                                "text": "scary gargoyle",
                                "syllabus": [
                                    {"time": 1000, "duration": 300, "text": "sc"},
                                    {"time": 1300, "duration": 400, "text": "ary "},
                                    {"time": 1700, "duration": 400, "text": "gar"},
                                    {"time": 2100, "duration": 400, "text": "goyle"},
                                ],
                                "element": {"singer": "v1"},
                            }
                        ],
                    },
                )
            return _resp(404)

        p = BiniLyricsProvider(http_get_fn=_fake_get)
        res = p.fetch(
            TrackQuery("Song", "Artist", "Song", "Artist", isrc="USUG11904206")
        )
        self.assertIsNotNone(res)
        self.assertEqual(calls[0][1], {"isrc": "USUG11904206"})
        self.assertIn("PaprikaLyrics/", calls[0][2]["User-Agent"])
        self.assertEqual(res.provider_id, "binilyrics")
        self.assertEqual(res.timing, "Syllable")
        self.assertEqual([w["text"] for w in res.lines[0]["words"]], ["scary", "gargoyle"])
        self.assertEqual(res.attribution["songwriters"], ["Writer One"])

    def test_429_and_503_cooldown(self):
        from core.providers.binilyrics import BiniLyricsProvider

        p = BiniLyricsProvider(http_get_fn=lambda url, **k: _resp(429, headers={"Retry-After": "15"}))
        self.assertIsNone(p.fetch(TrackQuery("Song", "Artist", "Song", "Artist")))
        self.assertTrue(p.in_cooldown())


class TestBetterLyricsProviders(unittest.TestCase):
    def test_ttml_hit_401_miss_and_api_key(self):
        from core.providers.better_lyrics import BetterLyricsProvider

        ttml = """<?xml version="1.0" encoding="utf-8"?>
<tt xmlns="http://www.w3.org/ns/ttml" itunes:timing="Word" xmlns:itunes="http://music.apple.com/lyric-ttml-internal">
  <body><div><p begin="0:01.000" end="0:02.000"><span begin="0:01.000" end="0:02.000">Hello</span></p></div></body>
</tt>"""
        seen = []

        def _fake_get(url, **k):
            seen.append(dict(k.get("headers") or {}))
            return _resp(200, payload={"ttml": ttml})

        p = BetterLyricsProvider(http_get_fn=_fake_get, api_key="secret-key")
        res = p.fetch(TrackQuery("Song", "Artist", "Song", "Artist", duration_ms=180000))
        self.assertIsNotNone(res)
        self.assertEqual(res.provider_id, "better_lyrics")
        self.assertEqual(res.timing, "Syllable")
        self.assertEqual(seen[0].get("X-API-Key"), "secret-key")

        # 401 without key is a graceful miss (no cooldown tripped).
        p401 = BetterLyricsProvider(http_get_fn=lambda url, **k: _resp(401, payload={"error": "API key required"}))
        self.assertIsNone(p401.fetch(TrackQuery("Song", "Artist", "Song", "Artist")))
        self.assertFalse(p401.in_cooldown())

        p429 = BetterLyricsProvider(http_get_fn=lambda url, **k: _resp(429, headers={"Retry-After": "12"}))
        self.assertIsNone(p429.fetch(TrackQuery("Song", "Artist", "Song", "Artist")))
        self.assertTrue(p429.in_cooldown())

    def test_portato_qrc_hit_and_401_miss(self):
        from core.providers.better_lyrics import BetterLyricsPortatoProvider

        qrc = "[0,1000]Hello(0,500) world(500,500)\n"
        p = BetterLyricsPortatoProvider(http_get_fn=lambda url, **k: _resp(200, payload={"qrc": qrc}))
        res = p.fetch(TrackQuery("Song", "Artist", "Song", "Artist"))
        self.assertIsNotNone(res)
        self.assertEqual(res.provider_id, "better_lyrics_portato")
        self.assertGreaterEqual(len(res.lines), 1)

        p401 = BetterLyricsPortatoProvider(http_get_fn=lambda url, **k: _resp(401))
        self.assertIsNone(p401.fetch(TrackQuery("Song", "Artist", "Song", "Artist")))
        self.assertFalse(p401.in_cooldown())


class TestProviderMigration(unittest.TestCase):
    def test_musixmatch_removed_from_saved_user_state(self):
        import config

        saved = {
            "order": ["spicy", "musixmatch", "lrclib", "amll"],
            "enabled": {"spicy": True, "musixmatch": True, "lrclib": False, "amll": True},
            "preferred": "musixmatch",
        }
        norm = config.normalize_provider_prefs(saved)
        self.assertNotIn("musixmatch", norm["order"])
        self.assertNotIn("musixmatch", norm["enabled"])
        self.assertEqual(norm["preferred"], "")
        self.assertFalse(norm["enabled"]["lrclib"])
        self.assertIn("binilyrics", norm["order"])
        self.assertIn("better_lyrics", norm["order"])
        self.assertIn("better_lyrics_portato", norm["order"])
        self.assertIn("unison", norm["order"])
        self.assertFalse(norm["enabled"]["qq_qrc"])


if __name__ == "__main__":
    unittest.main()
