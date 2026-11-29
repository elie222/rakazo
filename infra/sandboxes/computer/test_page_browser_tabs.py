"""Offline tests for the side panel's read-only "tabs" command."""
import importlib.machinery
import importlib.util
import subprocess
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

HERE = Path(__file__).parent
sys.path.insert(0, str(HERE))
loader = importlib.machinery.SourceFileLoader("page_browser_tabs", str(HERE / "rakazo-page-browser"))
spec = importlib.util.spec_from_loader(loader.name, loader)
helper = importlib.util.module_from_spec(spec)
loader.exec_module(helper)

TABS = [
    {"id": "A", "type": "page", "title": "Example", "url": "https://example.com/"},
    {"id": "W", "type": "service_worker", "title": "", "url": "https://example.com/sw.js"},
    {"id": "B", "type": "page", "title": "Other", "url": "https://other.example/"},
]


def xdotool(args, **_kwargs):
    command = args[1:]
    if command == ["getdisplaygeometry"]:
        return b"1920 1080\n"
    if command == ["getactivewindow"]:
        return b"42\n"
    if command[:1] == ["getwindowclassname"]:
        return b"Chromium\n"
    if command[:2] == ["getwindowgeometry", "--shell"]:
        return b"WINDOW=42\nX=100\nY=40\nWIDTH=1280\nHEIGHT=900\nSCREEN=0\n"
    raise subprocess.CalledProcessError(1, args)


class TabsTest(unittest.TestCase):
    def test_lists_pages_and_the_browser_window_without_touching_them(self):
        with patch.object(helper, "browser_closed", return_value=False), \
                patch.object(helper, "http_get_json", return_value=TABS) as get, \
                patch.object(helper.subprocess, "check_output", side_effect=xdotool):
            state = helper.browser_tabs_state(9222)
        get.assert_called_once_with("http://127.0.0.1:9222/json/list")
        self.assertEqual(state["tabs"], [
            {"id": "A", "title": "Example", "url": "https://example.com/"},
            {"id": "B", "title": "Other", "url": "https://other.example/"},
        ])
        self.assertEqual(state["window"], {"x": 100, "y": 40, "width": 1280, "height": 900})
        self.assertEqual(state["screen"], {"width": 1920, "height": 1080})
        self.assertTrue(state["available"])

    def test_no_browser_reads_as_unavailable_and_starts_nothing(self):
        with patch.object(helper, "browser_closed", return_value=True), \
                patch.object(helper, "http_get_json") as get:
            state = helper.browser_tabs_state(9222)
        get.assert_not_called()
        self.assertEqual(state, {"ok": True, "available": False, "tabs": [], "window": None, "screen": None})

    def test_another_window_in_front_leaves_the_crop_out(self):
        def other(args, **kwargs):
            if args[1:2] == ["getwindowclassname"]:
                return b"xterm\n"
            return xdotool(args, **kwargs)
        with patch.object(helper, "browser_closed", return_value=False), \
                patch.object(helper, "http_get_json", return_value=TABS), \
                patch.object(helper.subprocess, "check_output", side_effect=other):
            state = helper.browser_tabs_state(9222)
        self.assertIsNone(state["window"])


if __name__ == "__main__":
    unittest.main()
