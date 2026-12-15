"""Expose Camouwolf as a Chromium executable on Rakazo's existing display."""

import json
import os
import sys
from pathlib import Path

from camoucore.exceptions import InvalidLocale
from camouwolf import DefaultAddons, launch_options


def browser_options(locale):
    return launch_options(
        executable_path=str(Path(__file__).parent / "browser/camouwolf"),
        os="linux",
        headless=False,
        locale=locale,
        config={"timezone": os.environ.get("TZ") or "UTC"},
        exclude_addons=list(DefaultAddons),
        enable_cache=True,
    )


def remember_profile(directory):
    # Chromium changes Local State when it opens the optional profile. Save the
    # previous directory once, until the bundled browser consumes it on return.
    directory.mkdir(parents=True, exist_ok=True)
    marker = directory / ".rakazo-return-profile"
    if marker.exists():
        return
    try:
        state = json.loads((directory / "Local State").read_text())
        name = state["profile"]["last_used"]
    except (OSError, ValueError, KeyError, TypeError):
        name = "Default"
    if not isinstance(name, str) or not name or name in ("Camouwolf", ".", "..") or any(c in name for c in "/\r\n"):
        name = "Default"
    try:
        with marker.open("x") as output:
            print(name, file=output)
    except FileExistsError:
        pass


for arg in sys.argv[1:]:
    if arg.startswith("--user-data-dir="):
        remember_profile(Path(arg.split("=", 1)[1]))
        break

language = os.environ.get("LANGUAGE") or "en-US"
try:
    options = browser_options(language)
except InvalidLocale:
    # Camouwolf requires a region for script tags such as zh-Hant. Chromium
    # still gets the account language through LANGUAGE and --accept-lang.
    options = browser_options("en-US")
options["env"]["LANGUAGE"] = language
binary = options["executable_path"]
# Keep the same X11 instance name that the desktop uses to focus Chromium.
options["env"]["CHROME_DESKTOP"] = "chromium.desktop"
# Rakazo maximizes the browser on its assigned screen.
args = [
    arg for arg in options["args"]
    if not arg.startswith(("--window-size=", "--window-position=", "--accept-lang=", "--lang="))
]
os.execve(binary, [binary, *args, "--profile-directory=Camouwolf", *sys.argv[1:]], options["env"])
