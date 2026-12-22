import unittest

from core import tray


class TrayDispatchTest(unittest.TestCase):
    def test_dispatches_every_menu_action(self):
        called = []
        callbacks = {
            "toggle_visible": lambda: called.append("toggle_visible"),
            "toggle_click_through": lambda: called.append("toggle_click_through"),
            "toggle_mini": lambda: called.append("toggle_mini"),
            "toggle_ontop": lambda: called.append("toggle_ontop"),
            "open_settings": lambda: called.append("open_settings"),
            "check_updates": lambda: called.append("check_updates"),
            "quit": lambda: called.append("quit"),
        }
        action_ids = [
            tray.ACTION_TOGGLE_VISIBLE,
            tray.ACTION_TOGGLE_CLICK_THROUGH,
            tray.ACTION_TOGGLE_MINI,
            tray.ACTION_TOGGLE_ONTOP,
            tray.ACTION_OPEN_SETTINGS,
            tray.ACTION_CHECK_UPDATES,
            tray.ACTION_QUIT,
        ]
        for action_id in action_ids:
            self.assertTrue(tray.dispatch_tray_action(action_id, callbacks))

        self.assertEqual(
            called,
            [
                "toggle_visible",
                "toggle_click_through",
                "toggle_mini",
                "toggle_ontop",
                "open_settings",
                "check_updates",
                "quit",
            ],
        )

    def test_unknown_or_missing_callback_returns_false(self):
        self.assertFalse(tray.dispatch_tray_action(9999, {}))
        self.assertFalse(tray.dispatch_tray_action(tray.ACTION_QUIT, {}))
        self.assertFalse(tray.dispatch_tray_action(tray.ACTION_QUIT, {"quit": None}))

    def test_callback_exception_is_swallowed_safely(self):
        def boom():
            raise RuntimeError("boom")

        self.assertFalse(tray.dispatch_tray_action(tray.ACTION_OPEN_SETTINGS, {"open_settings": boom}))

    def test_read_flag_handles_errors_and_defaults(self):
        self.assertTrue(tray._read_flag(None, "visible", default=True))
        self.assertFalse(tray._read_flag(lambda: 1 / 0, "visible", default=False))
        self.assertTrue(tray._read_flag(lambda: {"visible": 1}, "visible", default=False))


if __name__ == "__main__":
    unittest.main()
