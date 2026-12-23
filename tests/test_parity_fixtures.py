"""Validates all shared JSON parity fixtures in tests/fixtures/parity/ against Python."""

import json
from pathlib import Path
from types import SimpleNamespace
import unittest

from core.parser import parse_lrc, parse_spicy_body
from core.providers import (
    NetEaseYrcProvider,
    TrackQuery,
    UnisonProvider,
    parse_qrc,
    parse_yrc,
)
from core.providers.better_lyrics import (
    BetterLyricsPortatoProvider,
    BetterLyricsProvider,
)
from core.providers.binilyrics import BiniLyricsProvider
from core.timeline import PositionClock
from core.ttml import parse_ttml

FIXTURES_DIR = Path(__file__).resolve().parent / "fixtures" / "parity"


def _load_fixture(name: str) -> dict:
    path = FIXTURES_DIR / name
    with path.open("r", encoding="utf-8") as fh:
        return json.load(fh)


def _fake_resp(spec: dict):
    status = spec.get("status", 200)
    headers = spec.get("headers") or {}
    text = spec.get("body_text", "")
    has_json = "body_json" in spec
    payload = spec.get("body_json")

    def _json():
        if not has_json:
            raise ValueError("not json")
        return payload

    return SimpleNamespace(status_code=status, text=text, headers=headers, json=_json)


class TimelineParityFixturesTest(unittest.TestCase):
    def test_timeline_cases(self):
        data = _load_fixture("timeline_cases.json")
        self.assertEqual(data["version"], 1)
        self.assertGreaterEqual(len(data["cases"]), 1)

        for case in data["cases"]:
            with self.subTest(case=case["id"]):
                clock = PositionClock()
                readings = []
                for ev in case["events"]:
                    op = ev["op"]
                    if op == "observe":
                        reading = clock.observe(
                            ev.get("pos_ms"),
                            ev["wall_ms"] / 1000.0,
                            playing=ev.get("playing", True),
                            rate=ev.get("rate", 1.0),
                            duration_ms=ev.get("duration_ms"),
                            sample_age_ms=ev.get("sample_age_ms"),
                            quantized_ms=ev.get("quantized_ms", 0.0),
                        )
                        readings.append(reading)
                    elif op == "note_playing":
                        clock.note_playing(ev["playing"], ev["wall_ms"] / 1000.0)
                        readings.append(None)
                    elif op == "note_seek":
                        clock.note_seek(ev["pos_ms"], ev["wall_ms"] / 1000.0)
                        readings.append(None)
                    elif op == "cancel_seek":
                        clock.cancel_seek()
                        readings.append(None)
                    elif op == "reset":
                        clock.reset()
                        readings.append(None)
                    else:
                        self.fail(f"Unknown event op: {op}")

                for exp in case["expected"]:
                    r = readings[exp["index"]]
                    self.assertIsNotNone(r)
                    self.assertAlmostEqual(r.position_ms, exp["predicted_ms"], places=6)
                    if "discontinuity" in exp:
                        self.assertEqual(r.discontinuity, exp["discontinuity"])
                    if "held" in exp:
                        self.assertEqual(r.held, exp["held"])
                    if "correction_ms" in exp:
                        self.assertAlmostEqual(r.correction_ms, exp["correction_ms"], places=6)
                    if "jump_ms" in exp:
                        if exp["jump_ms"] is None:
                            self.assertIsNone(r.jump_ms)
                        else:
                            self.assertAlmostEqual(r.jump_ms, exp["jump_ms"], places=6)


class TtmlParityFixturesTest(unittest.TestCase):
    def test_ttml_cases(self):
        data = _load_fixture("ttml_cases.json")
        self.assertEqual(data["version"], 1)
        self.assertGreaterEqual(len(data["cases"]), 1)

        for case in data["cases"]:
            with self.subTest(case=case["id"]):
                lines, meta = parse_ttml(case["xml"])
                exp_meta = case.get("expected_meta") or {}
                for k, v in exp_meta.items():
                    if k == "errorContains":
                        self.assertIn(v, meta.get("error", ""))
                    else:
                        self.assertEqual(meta.get(k), v, f"meta[{k}]")

                exp_lines = case["expected_lines"]
                self.assertEqual(len(lines), len(exp_lines))
                for actual, exp in zip(lines, exp_lines):
                    self.assertEqual(actual["text"], exp["text"])
                    self.assertEqual(actual["startTimeMs"], exp["startTimeMs"])
                    self.assertEqual(actual["endTimeMs"], exp["endTimeMs"])
                    self.assertEqual(actual["isBackground"], exp["isBackground"])
                    if "translation" in exp:
                        self.assertEqual(actual.get("translation", ""), exp["translation"])
                    if "transliteration" in exp:
                        self.assertEqual(actual.get("transliteration", ""), exp["transliteration"])
                    if "wordTexts" in exp:
                        self.assertEqual([w["text"] for w in actual["words"]], exp["wordTexts"])
                    if "words" in exp:
                        self.assertEqual(len(actual["words"]), len(exp["words"]))
                        for aw, ew in zip(actual["words"], exp["words"]):
                            self.assertEqual(aw["text"], ew["text"])
                            self.assertEqual(aw["startTimeMs"], ew["startTimeMs"])
                            self.assertEqual(aw["endTimeMs"], ew["endTimeMs"])
                            if "syllableTexts" in ew:
                                self.assertEqual(
                                    [s["text"] for s in aw["syllables"]],
                                    ew["syllableTexts"],
                                )


class ParserParityFixturesTest(unittest.TestCase):
    def test_parser_cases(self):
        data = _load_fixture("parser_cases.json")
        self.assertEqual(data["version"], 1)
        self.assertGreaterEqual(len(data["cases"]), 1)

        for case in data["cases"]:
            with self.subTest(case=case["id"]):
                fmt = case["format"]
                if fmt == "lrc":
                    lines = parse_lrc(case["raw"])
                elif fmt == "yrc":
                    lines = parse_yrc(case["raw"], translation_text=case.get("translation_text", ""))
                elif fmt == "qrc":
                    lines = parse_qrc(case["raw"])
                else:
                    self.fail(f"Unknown parser format: {fmt}")

                exp_lines = case["expected_lines"]
                self.assertEqual(len(lines), len(exp_lines))
                for actual, exp in zip(lines, exp_lines):
                    self.assertEqual(actual["text"], exp["text"])
                    self.assertEqual(round(actual["startTimeMs"]), exp["startTimeMs"])
                    if "endTimeMs" in exp:
                        self.assertEqual(round(actual["endTimeMs"]), exp["endTimeMs"])
                    if "isBackground" in exp:
                        self.assertEqual(bool(actual.get("isBackground")), exp["isBackground"])
                    if "translation" in exp:
                        self.assertEqual(actual.get("translation", ""), exp["translation"])
                    if "wordTexts" in exp:
                        self.assertEqual([w["text"] for w in actual["words"]], exp["wordTexts"])
                    if "words" in exp:
                        self.assertEqual(len(actual["words"]), len(exp["words"]))
                        for aw, ew in zip(actual["words"], exp["words"]):
                            if "syllableTexts" in ew:
                                self.assertEqual(
                                    [s["text"] for s in aw["syllables"]],
                                    ew["syllableTexts"],
                                )


class ProviderParityFixturesTest(unittest.TestCase):
    def _make_query(self, q: dict) -> TrackQuery:
        title = q["title"]
        artist = q["artist"]
        return TrackQuery(
            title=title,
            artist=artist,
            clean_title=title,
            primary_artist=artist,
            album=q.get("album", ""),
            duration_ms=q.get("duration_ms"),
            isrc=q.get("isrc", ""),
            spotify_track_id=q.get("spotify_track_id", ""),
        )

    def test_provider_cases(self):
        data = _load_fixture("provider_cases.json")
        self.assertEqual(data["version"], 1)
        self.assertGreaterEqual(len(data["cases"]), 1)

        for case in data["cases"]:
            with self.subTest(case=case["id"]):
                pid = case["provider"]
                exp = case["expected"]

                if pid == "spicy_body":
                    lines, syls = parse_spicy_body(case["body_json"])
                    self.assertEqual(syls, exp["syllables"])
                    self.assertEqual([l["text"] for l in lines], exp["line_texts"])
                    self.assertEqual([bool(l.get("isBackground")) for l in lines], exp["bg_flags"])
                    self.assertEqual([w["text"] for w in lines[0]["words"]], exp["words_first_line"])
                    self.assertEqual(lines[0]["startTimeMs"], exp["first_start_ms"])
                    continue

                if pid == "lrclib_parse":
                    lines = parse_lrc(case["body_json"]["syncedLyrics"])
                    self.assertEqual([l["text"] for l in lines], exp["line_texts"])
                    self.assertEqual(lines[0]["startTimeMs"], exp["first_start_ms"])
                    continue

                seen_headers = []

                def _get(url, **k):
                    seen_headers.append(dict(k.get("headers") or {}))
                    return _fake_resp(case["http"])

                if pid == "unison":
                    prov = UnisonProvider(http_get_fn=_get)
                    res = prov.fetch(self._make_query(case["query"]), cached_entry=case.get("cached_entry"))
                elif pid == "netease_yrc":
                    prov = NetEaseYrcProvider(
                        http_post_fn=lambda *a, **k: _fake_resp(case["http_post"]),
                        http_get_fn=_get,
                    )
                    res = prov.fetch(self._make_query(case["query"]))
                elif pid == "binilyrics":
                    prov = BiniLyricsProvider(http_get_fn=_get)
                    res = prov.fetch(self._make_query(case["query"]))
                elif pid == "better_lyrics":
                    prov = BetterLyricsProvider(http_get_fn=_get)
                    res = prov.fetch(self._make_query(case["query"]))
                elif pid == "better_lyrics_portato":
                    prov = BetterLyricsPortatoProvider(http_get_fn=_get)
                    res = prov.fetch(self._make_query(case["query"]))
                else:
                    self.fail(f"Unknown provider fixture type: {pid}")

                if not exp["hit"]:
                    self.assertIsNone(res)
                    if "cooldown" in exp:
                        self.assertEqual(prov.in_cooldown(), exp["cooldown"])
                    continue

                self.assertIsNotNone(res)
                if "source" in exp:
                    self.assertEqual(res.source, exp["source"])
                if "provider_id" in exp:
                    self.assertEqual(res.provider_id, exp["provider_id"])
                if "timing" in exp:
                    self.assertEqual(res.timing, exp["timing"])
                if "syllables" in exp:
                    self.assertEqual(res.syllables, exp["syllables"])
                if "etag" in exp:
                    self.assertEqual(res.extra_diag.get("etag"), exp["etag"])
                if "expect_if_none_match" in exp:
                    self.assertEqual(seen_headers[0].get("If-None-Match"), exp["expect_if_none_match"])
                if "line_texts" in exp:
                    self.assertEqual([l["text"] for l in res.lines], exp["line_texts"])
                if "words_first_line" in exp:
                    self.assertEqual([w["text"] for w in res.lines[0]["words"]], exp["words_first_line"])
                if "attribution" in exp:
                    for k, v in exp["attribution"].items():
                        self.assertEqual(res.attribution.get(k), v, f"attribution[{k}]")


if __name__ == "__main__":
    unittest.main()
