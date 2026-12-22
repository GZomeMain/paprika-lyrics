"""Windows Start-with-Windows helper via HKCU\\...\\Run.

Handles both PyInstaller frozen executables (onedir / onefile) and source runs
cleanly, and accepts an injectable winreg module for unit testing.
"""

from __future__ import annotations

from pathlib import Path
import sys

RUN_KEY_PATH = r"Software\Microsoft\Windows\CurrentVersion\Run"
APP_RUN_NAME = "PaprikaLyrics"

try:
    import winreg as _DEFAULT_WINREG
except ImportError:
    _DEFAULT_WINREG = None


def build_startup_command(
    is_frozen: bool,
    executable: str | Path,
    script_path: str | Path | None = None,
) -> str:
    """Format the Run registry command line for frozen or source execution."""
    exe_path = Path(executable).resolve()
    if is_frozen:
        return f'"{exe_path}"'

    # Prefer pythonw.exe next to sys.executable so startup launches without a console.
    if exe_path.name.lower() == "python.exe":
        pythonw = exe_path.with_name("pythonw.exe")
        if pythonw.is_file():
            exe_path = pythonw

    if script_path is None:
        return f'"{exe_path}"'
    script = Path(script_path).resolve()
    return f'"{exe_path}" "{script}"'


def _default_script_path() -> Path:
    return Path(__file__).resolve().parent.parent / "paprika_app.py"


def _resolve_command(
    is_frozen: bool | None = None,
    executable: str | Path | None = None,
    script_path: str | Path | None = None,
) -> str:
    frozen = bool(getattr(sys, "frozen", False)) if is_frozen is None else bool(is_frozen)
    exe = sys.executable if executable is None else executable
    script = None if frozen else (script_path or _default_script_path())
    return build_startup_command(frozen, exe, script)


def read_startup_command(winreg_mod=None) -> str | None:
    """Return the current HKCU Run command string, or None if not registered."""
    reg = _DEFAULT_WINREG if winreg_mod is None else winreg_mod
    if reg is None:
        return None
    try:
        with reg.OpenKey(reg.HKEY_CURRENT_USER, RUN_KEY_PATH, 0, reg.KEY_READ) as key:
            value, _ = reg.QueryValueEx(key, APP_RUN_NAME)
            return str(value) if value else None
    except FileNotFoundError:
        return None
    except OSError:
        return None


def is_startup_enabled(winreg_mod=None) -> bool:
    """Return True if the HKCU Run value is currently present."""
    return read_startup_command(winreg_mod=winreg_mod) is not None


def set_startup_enabled(
    enabled: bool,
    is_frozen: bool | None = None,
    executable: str | Path | None = None,
    script_path: str | Path | None = None,
    winreg_mod=None,
) -> tuple[bool, str | None]:
    """Enable or disable Start with Windows.

    Returns (ok, error_message).
    """
    reg = _DEFAULT_WINREG if winreg_mod is None else winreg_mod
    if reg is None:
        return False, "Windows registry is unavailable on this platform."
    try:
        if enabled:
            command = _resolve_command(is_frozen, executable, script_path)
            with reg.CreateKeyEx(reg.HKEY_CURRENT_USER, RUN_KEY_PATH, 0, reg.KEY_SET_VALUE) as key:
                reg.SetValueEx(key, APP_RUN_NAME, 0, reg.REG_SZ, command)
        else:
            with reg.OpenKey(reg.HKEY_CURRENT_USER, RUN_KEY_PATH, 0, reg.KEY_SET_VALUE) as key:
                try:
                    reg.DeleteValue(key, APP_RUN_NAME)
                except FileNotFoundError:
                    pass
        return True, None
    except FileNotFoundError:
        return (True, None) if not enabled else (False, "Registry key not found.")
    except OSError as exc:
        return False, str(exc)


def reconcile_startup_setting(
    is_frozen: bool | None = None,
    executable: str | Path | None = None,
    script_path: str | Path | None = None,
    winreg_mod=None,
) -> bool:
    """Refresh the existing HKCU Run entry if the executable moved.

    Only rewrites the registry value when it ALREADY exists — never silently
    re-enables startup if the user removed or disabled it externally.

    Returns the live startup-enabled state.
    """
    existing = read_startup_command(winreg_mod=winreg_mod)
    if existing is None:
        return False
    expected = _resolve_command(is_frozen, executable, script_path)
    if existing.strip().lower() != expected.strip().lower():
        set_startup_enabled(
            True,
            is_frozen=is_frozen,
            executable=executable,
            script_path=script_path,
            winreg_mod=winreg_mod,
        )
    return True
