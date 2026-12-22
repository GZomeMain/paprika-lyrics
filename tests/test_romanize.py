import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from core import romanize
from storage import CacheManager


class ScriptDetectionTest(unittest.TestCase):
    def test_latin_returns_latin(self):
        self.assertEqual(romanize.detect_script("Hello world, 123!"), "latin")

    def test_japanese_kana_and_kanji(self):
        self.assertEqual(romanize.detect_script("夜に駆ける"), "japanese")
        self.assertEqual(romanize.detect_script("カタカナ"), "japanese")

    def test_korean_hangul(self):
        self.assertEqual(romanize.detect_script("사랑해 너를"), "korean")

    def test_chinese_hanzi_without_kana(self):
        self.assertEqual(romanize.detect_script("你好世界"), "chinese")

    def test_cyrillic(self):
        self.assertEqual(romanize.detect_script("Привет мир"), "cyrillic")

    def test_other_non_latin(self):
        self.assertEqual(romanize.detect_script("مرحبا"), "other_non_latin")
        self.assertEqual(romanize.detect_script("नमस्ते"), "other_non_latin")

    def test_needs_romanization_skips_local_and_already_romanized(self):
        ko = [{"text": "사랑해", "isBackground": False}]
        self.assertTrue(romanize.needs_romanization(ko, "LRCLIB"))
        self.assertFalse(romanize.needs_romanization(ko, "Local TTML"))
        already = [{"text": "사랑해", "isBackground": False, "transliteration": "saranghae"}]
        self.assertFalse(romanize.needs_romanization(already, "LRCLIB"))
        latin = [{"text": "Never gonna give you up", "isBackground": False}]
        self.assertFalse(romanize.needs_romanization(latin, "LRCLIB"))


class RomanizerOutputTest(unittest.TestCase):
    def test_hangul_pure_python_romanization(self):
        out = romanize.romanize_hangul("사랑")
        self.assertEqual(out, "sarang")
        self.assertEqual(romanize.romanize_hangul("한글"), "hangeul")

    def test_cyrillic_pure_python_romanization(self):
        self.assertEqual(romanize.romanize_cyrillic("Привет"), "Privet")
        self.assertEqual(romanize.romanize_cyrillic("мир"), "mir")

    def test_enrich_lines_skips_background_and_existing(self):
        lines = [
            {"text": "Привет мир", "isBackground": False},
            {"text": "사랑", "isBackground": True},
            {"text": "한글", "isBackground": False, "transliteration": "custom"},
            {"text": "Hello", "isBackground": False},
        ]
        enriched, patches = romanize.enrich_lines_secondary(lines, source="LRCLIB")
        self.assertEqual(len(patches), 1)
        self.assertEqual(patches[0]["index"], 0)
        self.assertEqual(patches[0]["transliteration"], "Privet mir")
        self.assertEqual(enriched[0]["transliteration"], "Privet mir")
        self.assertNotIn("transliteration", enriched[1])
        self.assertEqual(enriched[2]["transliteration"], "custom")
        # Original list/dicts must not be mutated.
        self.assertNotIn("transliteration", lines[0])

    def test_dominant_japanese_preserves_kanji_only_lines(self):
        lines = [
            {"text": "夜に駆ける", "isBackground": False},
            {"text": "東京", "isBackground": False},
        ]
        self.assertEqual(romanize.detect_lines_script(lines), "japanese")
        with mock.patch.object(romanize, "romanize_text", return_value="tokyo") as spy:
            romanize.enrich_lines_secondary(lines, source="LRCLIB")
        scripts_called = [call.kwargs.get("script") for call in spy.call_args_list]
        self.assertEqual(scripts_called, ["japanese", "japanese"])


class CachePreserveSavedAtTest(unittest.TestCase):
    def test_update_lyrics_lines_preserves_saved_at(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_path = Path(tmp) / "user_state.json"
            cache_path = Path(tmp) / "lyrics_cache.json"
            mgr = CacheManager(state_filepath=state_path, cache_filepath=cache_path)
            original_ts = time.time() - 3600.0
            with mgr._lock:
                mgr._cache_data["lyrics"]["track-1"] = {
                    "parser_version": 13,
                    "source": "LRCLIB",
                    "lines": [{"text": "Привет", "isBackground": False}],
                    "track_id": "t1",
                    "syllables": 0,
                    "attribution": {},
                    "saved_at": original_ts,
                }
            new_lines = [{"text": "Привет", "isBackground": False, "transliteration": "Privet"}]
            ok = mgr.update_lyrics_lines("track-1", new_lines)
            self.assertTrue(ok)
            entry = mgr.get_lyrics("track-1", 13)
            self.assertIsNotNone(entry)
            self.assertEqual(entry["saved_at"], original_ts)
            self.assertEqual(entry["lines"][0]["transliteration"], "Privet")
            self.assertFalse(mgr.update_lyrics_lines("missing-key", new_lines))
            mgr.flush()


if __name__ == "__main__":
    unittest.main()
