from pathlib import Path
import tempfile
import unittest

from core import autostart


class _FakeKey:
    def __init__(self, store: dict, path: str):
        self._store = store
        self._path = path

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False


class _FakeWinReg:
    HKEY_CURRENT_USER = object()
    KEY_READ = 1
    KEY_SET_VALUE = 2
    REG_SZ = 1

    def __init__(self, initial: dict | None = None):
        self.store: dict[str, dict[str, str]] = {}
        if initial:
            self.store[autostart.RUN_KEY_PATH] = dict(initial)
        self.set_calls = 0
        self.delete_calls = 0

    def OpenKey(self, root, path, reserved=0, access=0):
        if path not in self.store:
            raise FileNotFoundError(path)
        return _FakeKey(self.store, path)

    def CreateKeyEx(self, root, path, reserved=0, access=0):
        self.store.setdefault(path, {})
        return _FakeKey(self.store, path)

    def QueryValueEx(self, key: _FakeKey, name: str):
        bucket = self.store.get(key._path, {})
        if name not in bucket:
            raise FileNotFoundError(name)
        return bucket[name], self.REG_SZ

    def SetValueEx(self, key: _FakeKey, name: str, reserved: int, reg_type: int, value: str):
        self.store.setdefault(key._path, {})[name] = value
        self.set_calls += 1

    def DeleteValue(self, key: _FakeKey, name: str):
        bucket = self.store.get(key._path, {})
        if name not in bucket:
            raise FileNotFoundError(name)
        del bucket[name]
        self.delete_calls += 1


class AutostartTest(unittest.TestCase):
    def test_build_startup_command_frozen(self):
        with tempfile.TemporaryDirectory() as tmp:
            exe = Path(tmp) / "PaprikaLyrics.exe"
            exe.write_bytes(b"")
            cmd = autostart.build_startup_command(True, exe)
            self.assertEqual(cmd, f'"{exe.resolve()}"')

    def test_build_startup_command_source_prefers_pythonw(self):
        with tempfile.TemporaryDirectory() as tmp:
            py = Path(tmp) / "python.exe"
            pyw = Path(tmp) / "pythonw.exe"
            script = Path(tmp) / "paprika_app.py"
            py.write_bytes(b"")
            pyw.write_bytes(b"")
            script.write_text("# app\n", encoding="utf-8")
            cmd = autostart.build_startup_command(False, py, script)
            self.assertEqual(cmd, f'"{pyw.resolve()}" "{script.resolve()}"')

    def test_build_startup_command_source_falls_back_to_python(self):
        with tempfile.TemporaryDirectory() as tmp:
            py = Path(tmp) / "python.exe"
            script = Path(tmp) / "paprika_app.py"
            py.write_bytes(b"")
            script.write_text("# app\n", encoding="utf-8")
            cmd = autostart.build_startup_command(False, py, script)
            self.assertEqual(cmd, f'"{py.resolve()}" "{script.resolve()}"')

    def test_enable_query_disable_with_mocked_winreg(self):
        reg = _FakeWinReg()
        self.assertFalse(autostart.is_startup_enabled(winreg_mod=reg))

        ok, err = autostart.set_startup_enabled(
            True,
            is_frozen=True,
            executable=r"C:\Apps\PaprikaLyrics\PaprikaLyrics.exe",
            winreg_mod=reg,
        )
        self.assertTrue(ok)
        self.assertIsNone(err)
        self.assertTrue(autostart.is_startup_enabled(winreg_mod=reg))
        self.assertIn("PaprikaLyrics.exe", autostart.read_startup_command(winreg_mod=reg))

        ok, err = autostart.set_startup_enabled(False, winreg_mod=reg)
        self.assertTrue(ok)
        self.assertIsNone(err)
        self.assertFalse(autostart.is_startup_enabled(winreg_mod=reg))

        # Deleting a missing value succeeds cleanly.
        ok, err = autostart.set_startup_enabled(False, winreg_mod=reg)
        self.assertTrue(ok)
        self.assertIsNone(err)

    def test_reconcile_does_not_re_enable_when_missing(self):
        reg = _FakeWinReg()
        enabled = autostart.reconcile_startup_setting(
            is_frozen=True,
            executable=r"C:\Apps\PaprikaLyrics\PaprikaLyrics.exe",
            winreg_mod=reg,
        )
        self.assertFalse(enabled)
        self.assertEqual(reg.set_calls, 0)

    def test_reconcile_updates_existing_moved_executable(self):
        reg = _FakeWinReg(initial={autostart.APP_RUN_NAME: r'"C:\Old\PaprikaLyrics.exe"'})
        enabled = autostart.reconcile_startup_setting(
            is_frozen=True,
            executable=r"C:\New\PaprikaLyrics.exe",
            winreg_mod=reg,
        )
        self.assertTrue(enabled)
        self.assertEqual(reg.set_calls, 1)
        self.assertIn(r"New\PaprikaLyrics.exe", autostart.read_startup_command(winreg_mod=reg))


if __name__ == "__main__":
    unittest.main()
