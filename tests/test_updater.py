import unittest

import requests

from core import updater


class _FakeResponse:
    def __init__(self, status_code: int, payload):
        self.status_code = status_code
        self._payload = payload

    def json(self):
        if isinstance(self._payload, BaseException):
            raise self._payload
        return self._payload


class UpdaterTest(unittest.TestCase):
    def test_parse_semver_and_compare(self):
        self.assertTrue(updater.is_newer_version("v0.4.0", "0.3.5"))
        self.assertTrue(updater.is_newer_version("0.3.6", "v0.3.5"))
        self.assertTrue(updater.is_newer_version("1.0.0", "0.9.9"))
        self.assertFalse(updater.is_newer_version("v0.3.5", "0.3.5"))
        self.assertFalse(updater.is_newer_version("0.3.4", "0.3.5"))
        # Final release sorts above prerelease of the same version.
        self.assertTrue(updater.is_newer_version("0.4.0", "0.4.0-rc.1"))
        self.assertFalse(updater.is_newer_version("0.4.0-rc.1", "0.4.0"))
        # Malformed tags never raise and return False.
        self.assertIsNone(updater.parse_semver("not-a-version"))
        self.assertFalse(updater.is_newer_version("bad-tag", "0.3.5"))
        self.assertFalse(updater.is_newer_version("0.4.0", None))

    def test_check_for_updates_available(self):
        def fake_get(url, headers=None, timeout=None):
            return _FakeResponse(
                200,
                {
                    "tag_name": "v0.4.0",
                    "html_url": "https://github.com/GZomeMain/paprika-lyrics/releases/tag/v0.4.0",
                },
            )

        res = updater.check_for_updates("0.3.5", http_get=fake_get)
        self.assertEqual(res["status"], "update_available")
        self.assertTrue(res["update_available"])
        self.assertEqual(res["latest_version"], "0.4.0")
        self.assertTrue(res["release_url"].endswith("/tag/v0.4.0"))

    def test_check_for_updates_up_to_date(self):
        def fake_get(url, headers=None, timeout=None):
            return _FakeResponse(200, {"tag_name": "v0.3.5"})

        res = updater.check_for_updates("0.3.5", http_get=fake_get)
        self.assertEqual(res["status"], "up_to_date")
        self.assertFalse(res["update_available"])
        self.assertEqual(res["latest_version"], "0.3.5")

    def test_check_for_updates_fails_silently_when_offline(self):
        def offline_get(url, headers=None, timeout=None):
            raise requests.ConnectionError("No network")

        res = updater.check_for_updates("0.3.5", http_get=offline_get)
        self.assertEqual(res["status"], "offline")
        self.assertFalse(res["update_available"])
        self.assertIsNone(res["latest_version"])

    def test_check_for_updates_handles_http_and_json_errors(self):
        res_403 = updater.check_for_updates(
            "0.3.5",
            http_get=lambda *a, **kw: _FakeResponse(403, {}),
        )
        self.assertEqual(res_403["status"], "error")
        self.assertFalse(res_403["update_available"])

        res_bad_json = updater.check_for_updates(
            "0.3.5",
            http_get=lambda *a, **kw: _FakeResponse(200, ValueError("bad json")),
        )
        self.assertEqual(res_bad_json["status"], "error")
        self.assertFalse(res_bad_json["update_available"])


if __name__ == "__main__":
    unittest.main()
