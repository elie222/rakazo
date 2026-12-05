#!/usr/bin/python3 -I
"""Token-auth desktop control for the Rakazo supervisor."""

import base64
import contextlib
import ctypes
import fcntl
import hmac
import json
import os
import re
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

TOKEN = os.environ.get("RAKAZO_COMPUTER_CONTROL_TOKEN", "")
# Commands this server starts are found only in the image's folders, never in the user's
# ~/.local/bin, and never get the control token.
CHILD_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"


def child_env(display):
    env = {key: value for key, value in os.environ.items() if key != "RAKAZO_COMPUTER_CONTROL_TOKEN"}
    return {**env, "PATH": CHILD_PATH, "DISPLAY": display}
MAX_BODY_BYTES = 256 * 1024
MAX_ARGV = 32
MAX_ARG_LEN = 16_384
KNOWN_LAUNCH = frozenset(
    {
        "rakazo-browser",
        "xterm",
    }
)
# Focus-or-launch wraps KNOWN_LAUNCH launchers: rakazo-focus-or-launch <launcher> [uri].
FOCUS_OR_LAUNCH = "rakazo-focus-or-launch"
CONTROL_TIMEOUT_SEC = 10
LAUNCH_SPAWN_POLL_SEC = 0.2
# A live browser opens a URL in this process, then exits. rakazo-browser caps the
# profile scan at 0.4s and that forward at 1.6s. This poll outlasts both, plus a
# little shell, so a forward that fails after the scan is not reported as success.
BROWSER_OPEN_POLL_SEC = 2.4
NATIVE_CAPTURES = {}
NATIVE_LOCK = threading.Lock()
DISPLAY_LOCKS = {}
DISPLAY_LOCKS_GUARD = threading.Lock()


def display_lock(display):
    with DISPLAY_LOCKS_GUARD:
        lock = DISPLAY_LOCKS.get(display)
        if lock is None:
            lock = threading.Lock()
            DISPLAY_LOCKS[display] = lock
        return lock


class NativeCapture:
    """Persistent MIT-SHM frame source with native lossless PNG encoding."""

    def __init__(self, display):
        library = ctypes.CDLL("/usr/local/lib/librakazo-xcapture.so")
        library.rakazo_xcapture_open.argtypes = [ctypes.c_char_p]
        library.rakazo_xcapture_open.restype = ctypes.c_void_p
        library.rakazo_xcapture_png.argtypes = [
            ctypes.c_void_p,
            ctypes.POINTER(ctypes.POINTER(ctypes.c_ubyte)),
            ctypes.POINTER(ctypes.c_size_t),
            ctypes.POINTER(ctypes.c_int),
            ctypes.POINTER(ctypes.c_int),
        ]
        library.rakazo_xcapture_png.restype = ctypes.c_int
        library.rakazo_xcapture_damage.argtypes = [
            ctypes.c_void_p,
            ctypes.POINTER(ctypes.c_int),
            ctypes.POINTER(ctypes.c_int),
            ctypes.POINTER(ctypes.c_int),
            ctypes.POINTER(ctypes.c_int),
        ]
        library.rakazo_xcapture_damage.restype = ctypes.c_int
        library.rakazo_xinput_argv.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.POINTER(ctypes.c_char_p)]
        library.rakazo_xinput_argv.restype = ctypes.c_int
        library.rakazo_xcapture_close.argtypes = [ctypes.c_void_p]
        library.rakazo_xcapture_close.restype = None
        context = library.rakazo_xcapture_open(display.encode("utf-8"))
        if not context:
            raise RuntimeError("MIT-SHM capture is unavailable")
        self.library = library
        self.context = context

    def copy(self):
        png = ctypes.POINTER(ctypes.c_ubyte)()
        png_size = ctypes.c_size_t()
        width, height = ctypes.c_int(), ctypes.c_int()
        if self.library.rakazo_xcapture_png(
            self.context, ctypes.byref(png), ctypes.byref(png_size), ctypes.byref(width), ctypes.byref(height)
        ):
            raise RuntimeError("MIT-SHM screen capture failed")
        damage = (ctypes.c_int(), ctypes.c_int(), ctypes.c_int(), ctypes.c_int())
        changed = self.library.rakazo_xcapture_damage(
            self.context, *(ctypes.byref(value) for value in damage)
        )
        return (
            ctypes.string_at(png, png_size.value),
            width.value,
            height.value,
            ({"x": damage[0].value, "y": damage[1].value, "width": damage[2].value, "height": damage[3].value}
             if changed else None),
        )

    def act(self, argv):
        if not self.context:
            return -1
        encoded = (ctypes.c_char_p * len(argv))(*(value.encode("utf-8") for value in argv))
        return self.library.rakazo_xinput_argv(self.context, len(argv), encoded)

    def close(self):
        context = self.context
        self.context = None
        if context:
            self.library.rakazo_xcapture_close(context)


def native_capture(display, reset=False):
    if reset:
        drop_native_capture(display)
    existing = NATIVE_CAPTURES.get(display)
    if existing is not None:
        return existing
    try:
        capture = NativeCapture(display)
    except (OSError, RuntimeError):
        return None
    NATIVE_CAPTURES[display] = capture
    return capture


def drop_native_capture(display):
    stale = NATIVE_CAPTURES.pop(display, None)
    if stale is not None:
        stale.close()


def _is_int_string(value):
    if not value or value[0] == "-":
        return value[1:].isdigit() if len(value) > 1 else False
    return value.isdigit()


def allowed_xdotool_argv(argv):
    """Only xdotool forms emitted by containerActionStep / xdotoolCommand."""
    if len(argv) < 4 or argv[2] != "xdotool":
        return False
    op = argv[3]
    if op == "key":
        return len(argv) == 6 and argv[4] == "--clearmodifiers" and argv[5] != ""
    if op == "mousemove":
        if len(argv) == 7 and argv[4] == "--" and _is_int_string(argv[5]) and _is_int_string(argv[6]):
            return True
        if (
            len(argv) == 11
            and argv[4] == "--"
            and ASCII_INT.fullmatch(argv[5])
            and ASCII_INT.fullmatch(argv[6])
            and _allowed_wheel(argv[7:])
        ):
            return True
        return (
            len(argv) == 9
            and argv[4] == "--"
            and _is_int_string(argv[5])
            and _is_int_string(argv[6])
            and argv[7] in ("mousedown", "click")
            and argv[8] in ("1", "3")
        )
    if op == "mouseup":
        return len(argv) == 5 and argv[4] in ("1", "3")
    if op == "type":
        return len(argv) == 7 and argv[4] == "--clearmodifiers" and argv[5] == "--"
    if op == "click":
        return len(argv) == 7 and _allowed_wheel(argv[3:])
    return False


# ASCII digits only: str.isdigit() also accepts characters such as "²" that int() rejects.
ASCII_INT = re.compile(r"-?[0-9]+")
ASCII_COUNT = re.compile(r"[0-9]+")


def _allowed_wheel(argv):
    """A wheel scroll: click --repeat N with the up (4), down (5), left (6) or right (7) button."""
    return (
        len(argv) == 4
        and argv[0] == "click"
        and argv[1] == "--repeat"
        and ASCII_COUNT.fullmatch(argv[2]) is not None
        and 1 <= int(argv[2]) <= 20
        and argv[3] in ("4", "5", "6", "7")
    )


def control_command_index(argv):
    """Locate the executable after the optional supervisor-owned browser profile."""
    return 3 if len(argv) > 2 and argv[2].startswith("RAKAZO_BROWSER_PROFILE=") else 2


def allowed_control_argv(argv, display):
    """Only supervisor-shaped argv for the locked display."""
    if not isinstance(argv, list) or not (3 <= len(argv) <= MAX_ARGV):
        return False
    if any(not isinstance(value, str) or len(value) > MAX_ARG_LEN or "\0" in value for value in argv):
        return False
    if argv[0] != "env" or argv[1] != f"DISPLAY={display}":
        return False
    index = control_command_index(argv)
    if index >= len(argv):
        return False
    command = argv[index]
    if index == 3:
        profile = argv[2].removeprefix("RAKAZO_BROWSER_PROFILE=")
        if not re.fullmatch(r"/home/rakazo/\.browser-profiles/chromium-bot-[a-f0-9]{32}", profile):
            return False
        if command not in ("xdg-open", "rakazo-browser", FOCUS_OR_LAUNCH):
            return False
    if command == "xdotool":
        return allowed_xdotool_argv(argv)
    if command == "xdg-open":
        return len(argv) == index + 2
    if command == FOCUS_OR_LAUNCH:
        return (
            len(argv) in (index + 2, index + 3)
            and argv[index + 1] in KNOWN_LAUNCH
            and (index == 2 or argv[index + 1] == "rakazo-browser")
        )
    if "/" in command or command not in KNOWN_LAUNCH:
        return False
    return len(argv) in (index + 1, index + 2)


# The wrapper bounds each wmctrl call at 5s and may also wait out a browser
# forward. Wait for it to exit so a slow listing is not reported as success.
# computerControlTimeoutMs adds this per focus step on top of its 15s base.
FOCUS_COMPLETION_SEC = 5 + BROWSER_OPEN_POLL_SEC + 5 + 1


def is_long_lived_control(argv):
    """Apps and openers that must not be waited on under display_lock.

    The focus wrapper exits after it raises a window or detaches a spawn, so
    the caller waits for that exit instead of treating the wrapper as the app.
    """
    command = argv[control_command_index(argv)]
    if command == FOCUS_OR_LAUNCH:
        return False
    return command == "xdg-open" or command in KNOWN_LAUNCH


def launch_spawn_poll_sec(argv):
    index = control_command_index(argv)
    command = argv[index]
    if command == FOCUS_OR_LAUNCH:
        # The wrapped launcher keeps its own poll bound through the wrapper.
        command = argv[index + 1] if len(argv) > index + 1 else ""
    if command == "rakazo-browser":
        return BROWSER_OPEN_POLL_SEC
    return LAUNCH_SPAWN_POLL_SEC


# Debian's xdotool types a character with a key that already carries it, the lowest such keycode.
# For any other character it asks for keysym = code point below 0x100 and 0x01000000 | code
# point above, puts that keysym on a scratch key, presses it and empties the key again, once per
# character. Chromium reads the keymap through a second copy that catches up a moment later, so
# it often reads such a key with what it held before and drops or swaps letters. The control
# service therefore puts those keysyms on empty keys before xdotool runs, waits once for that copy
# to catch up, and leaves them there, like a keyboard layout, so the next text needs nothing.
# Only empty keys are taken, never one with a keysym. x11vnc puts what the person types on empty
# keys or on keys it added itself, so a key placed here is never one it takes. When something
# empties a placed key (the reclaim at the start of a control session, which waits for a text
# being typed to end, or x11vnc clearing a key it once added there), the next text finds the
# letter missing and places it again.
# A letter on a key the display started without is x11vnc's or another client's, and x11vnc
# empties or reuses its keys at any time, even while xdotool is typing with the keymap it read at
# its start. Such a letter is placed here too. x11vnc's keys are the lowest empty ones, so xdotool
# would still press x11vnc's copy; the service presses the key placed here by its keycode instead.
# The same goes for a letter x11vnc put in the second group of a layout key for a person's press,
# which xdotool would reach by locking group 2 while x11vnc may change it.
# x11vnc puts a letter there as the keysym noVNC sends, which for most letters beyond Latin-1 is
# their old X keysym, such as hebrew_aleph, and xdotool finds a key by the character it types, so
# letters on keys are compared by character, not by keysym value.
UNICODE_KEYSYM = 0x01000000
# The keymap as the display started, from `xmodmap -pke`. start.sh keeps it as soon as the
# display is up; a control session keeps it on images whose start.sh does not.
KEYMAP_ORIGINAL = "/tmp/rakazo/keymap-original-{}"
# A Unicode keysym as `xmodmap -pke` names it: U and the code point, or its value without a name.
UNICODE_KEYSYM_NAME = re.compile(r"U[0-9A-Fa-f]+|0x10[0-9a-f]{5}|0x110[0-9a-f]{4}")
# Empty keys left alone: x11vnc puts a character the person types and the keymap lacks on an
# empty key, and xdotool needs one for anything that could not be placed.
KEYMAP_RESERVE = 2
# One wait per keymap change, not per character. x11vnc waits 20 ms (X11VNC_KEYMAP_SETTLE_MS)
# for a single key; this covers a whole batch and a busy browser reading its events late.
KEYMAP_SETTLE_SEC = 0.05
# The keys this service put keysyms on, per display: keycode -> keysym.
PLACED_KEYS = {}
# Each control session's key reclaim empties a key the display started without only when it knows
# who put the letter there, since a layout or keymap the computer sets later can put letters on
# those keys too. This service records its keys here, one "<keycode> <keysym>" line each, and reads
# them back after a restart.
KEYMAP_PLACED = "/tmp/rakazo/keymap-placed-{}"
# The reclaim takes this lock too, so it never empties a key between the keymap read, the placing
# and the last press of a text.
KEYMAP_LOCK = "/tmp/rakazo/keymap-lock-{}"


def load_keysym_to_utf32():
    """libxkbcommon's keysym to code point, which xdotool reads keys with, or None without it."""
    try:
        function = ctypes.CDLL("libxkbcommon.so.0").xkb_keysym_to_utf32
    except (OSError, AttributeError):
        return None
    function.argtypes = [ctypes.c_uint32]
    function.restype = ctypes.c_uint32
    return function


KEYSYM_TO_UTF32 = load_keysym_to_utf32()


def keysym_character(keysym):
    """The character a keysym types, or None for a key that types none (F13, media keys)."""
    if keysym <= 0xFF:
        code = keysym
    elif UNICODE_KEYSYM <= keysym <= UNICODE_KEYSYM + 0x10FFFF:
        code = keysym - UNICODE_KEYSYM
    else:
        # Without libxkbcommon an old keysym counts as no character and xdotool types it as before.
        code = KEYSYM_TO_UTF32(keysym) if KEYSYM_TO_UTF32 and keysym <= 0xFFFFFFFF else 0
    if 0x20 <= code <= 0x7E or (0xA0 <= code <= 0x10FFFF and not 0xD800 <= code <= 0xDFFF):
        return chr(code)
    return None


def keysym_characters(keysyms):
    """The characters some keysyms type, with NoSymbol and keys that type none left out."""
    return {keysym_character(keysym) for keysym in keysyms if keysym} - {None}


def xdotool_keysym(char):
    """The keysym xdotool binds for a character, or None for one it never binds (controls)."""
    code = ord(char)
    if 0x20 <= code <= 0x7E or 0xA0 <= code <= 0xFF:
        return code
    if code < 0x100 or 0xD800 <= code <= 0xDFFF:
        return None
    return UNICODE_KEYSYM | code


def parse_keymap(text):
    """`xmodmap -pk` output as (lowest keycode, {keycode: [keysym, ...]}), NoSymbol as 0.

    Columns 3 and 4 are a key's second group, read as NoSymbol: a layout of one group repeats the
    first there, and x11vnc puts a person's letter there for one press and may change or clear it
    at any time, so a letter there is never one to type with (parse_second_groups reads them).
    """
    keymap = {}
    lowest = None
    for line in text.splitlines():
        found = re.match(r"There are \d+ KeySyms per KeyCode; KeyCodes range from (\d+) to \d+", line)
        if found:
            lowest = int(found.group(1))
            continue
        found = re.match(r"\s*(\d+)(?:\s|$)(.*)", line)
        if found:
            # The value before each "(name)"; a keysym without a name is printed as hex in both.
            values = re.findall(r"(0x[0-9a-fA-F]+)\s*\(", found.group(2))
            keysyms = [int(value, 16) for value in values]
            keysyms[2:4] = [0] * len(keysyms[2:4])
            keymap[int(found.group(1))] = keysyms
    if lowest is None and keymap:
        lowest = min(keymap)
    return lowest, keymap


def parse_second_groups(text):
    """Columns 3 and 4 of `xmodmap -pk` output, a key's second group: {keycode: [keysym, ...]}.

    xdotool finds a character on any group of any key and takes the lowest keycode, so a letter
    x11vnc put in a key's second group shadows the key this service placed it on.
    """
    second = {}
    for line in text.splitlines():
        found = re.match(r"\s*(\d+)(?:\s|$)(.*)", line)
        if found:
            values = re.findall(r"(0x[0-9a-fA-F]+)\s*\(", found.group(2))
            second[int(found.group(1))] = [int(value, 16) for value in values[2:4]]
    return second


def spare_keys(text):
    """The keycodes an `xmodmap -pke` snapshot shows without a symbol of the layout.

    Those hold nothing, media (XF86) keysyms, or Unicode keysyms that x11vnc or this service put
    there before a snapshot taken late, at the first control session of an older image.
    """
    spare = set()
    for line in text.splitlines():
        found = re.match(r"keycode\s+(\d+)\s*=(.*)", line)
        if found and all(
            name == "NoSymbol" or name.startswith("XF86") or UNICODE_KEYSYM_NAME.fullmatch(name)
            for name in found.group(2).split()
        ):
            spare.add(int(found.group(1)))
    return spare


def read_spare_keys(display):
    """The display's spare keys, or none when it has no snapshot, so every key counts as before."""
    try:
        with open(KEYMAP_ORIGINAL.format(display.removeprefix(":")), encoding="utf-8") as snapshot:
            return spare_keys(snapshot.read())
    except (OSError, ValueError):
        return set()


def read_placed_keys(display):
    """The keys this service recorded for the display, or none without a readable record."""
    try:
        with open(KEYMAP_PLACED.format(display.removeprefix(":")), encoding="utf-8") as record:
            return {int(keycode): int(keysym, 16) for keycode, keysym in (line.split() for line in record)}
    except (OSError, ValueError):
        return {}


def write_placed_keys(display, placed):
    """Record the keys this service placed letters on, whole, for the reclaim and a restart."""
    path = KEYMAP_PLACED.format(display.removeprefix(":"))
    try:
        with open(f"{path}.next", "w", encoding="utf-8") as record:
            record.write("".join(f"{keycode} 0x{keysym:x}\n" for keycode, keysym in sorted(placed.items())))
        os.replace(f"{path}.next", path)
    except OSError:
        # Without the record the reclaim leaves these keys as they are, which loses only room.
        pass


@contextlib.contextmanager
def keymap_lock(display):
    """Hold the display's keymap lock against the reclaim; without the lock file, go on as before."""
    descriptor = None
    try:
        descriptor = os.open(KEYMAP_LOCK.format(display.removeprefix(":")), os.O_RDONLY | os.O_CREAT, 0o666)
        fcntl.flock(descriptor, fcntl.LOCK_EX)
    except OSError:
        pass
    try:
        yield
    finally:
        if descriptor is not None:
            # Closing it releases the lock.
            os.close(descriptor)


def held_keys(keymap, placed):
    """The keys this service placed that still carry what it put there."""
    return {keycode: keysym for keycode, keysym in placed.items() if keysym in keymap.get(keycode, ())}


def layout_characters(keymap, ours, spare):
    """Characters on keys of the layout the display started with, which no one takes back."""
    return keysym_characters(
        keysym
        for keycode, keysyms in keymap.items()
        if keycode not in ours and keycode not in spare
        for keysym in keysyms
    )


def shadowed_characters(keymap, placed, spare, second=None):
    """Characters off the layout that xdotool would press elsewhere when that key is lower.

    Those on a key someone else added, and those in the second group (`second`, from
    parse_second_groups) of a key this service did not place, such as x11vnc's letter for a
    person's press: xdotool would lock group 2 for it, and x11vnc may change it meanwhile.
    """
    ours = held_keys(keymap, placed)
    added = keysym_characters(
        keysym
        for keycode, keysyms in keymap.items()
        if keycode in spare and keycode not in ours
        for keysym in keysyms
    )
    grouped = keysym_characters(
        keysym
        for keycode, keysyms in (second or {}).items()
        if keycode not in ours
        for keysym in keysyms
    )
    return (added | grouped) - layout_characters(keymap, ours, spare)


def plan_typing(text, lowest, keymap, placed, reserve=KEYMAP_RESERVE, spare=frozenset()):
    """Split text into pieces and the keys to place before each one.

    Returns [(piece, {keycode: keysym}), ...] whose pieces join back into text, or None when a
    character needs a key and there is none to take, so xdotool types the text as before.
    Only empty keys (every keysym NoSymbol) above the lowest keycode are taken, minus `reserve`,
    and keys this service placed that still carry what it put there. Placed keys hold their
    keysym in the first two columns, so the X server adds no other case and level 1 types it. A
    character counts as on the keyboard only on a key outside `spare`, the keys the display
    started without.
    """
    ours = held_keys(keymap, placed)
    fixed = layout_characters(keymap, ours, spare)
    # Highest first: x11vnc puts a person's missing characters on the lowest empty keys, so the
    # two never reach for the same key while a person and the bot type at once, and the reserve
    # leaves the lowest empty keys to x11vnc.
    empty = sorted(
        (
            keycode
            for keycode, keysyms in keymap.items()
            if keycode > lowest and keycode not in ours and not any(keysyms)
        ),
        reverse=True,
    )
    free = empty[: max(0, len(empty) - reserve)]
    capacity = len(free) + len(ours)
    pieces = []
    start = 0
    wanted = []
    for index, char in enumerate(text):
        keysym = xdotool_keysym(char)
        if keysym is None or char in fixed or keysym in wanted:
            continue
        if not capacity:
            return None
        if len(wanted) == capacity:
            pieces.append((text[start:index], wanted))
            start, wanted = index, []
        wanted.append(keysym)
    pieces.append((text[start:], wanted))
    keys = dict(ours)
    plan = []
    for piece, needed in pieces:
        missing = [keysym for keysym in needed if keysym not in keys.values()]
        # Empty keys first, so earlier letters stay; then placed keys this piece does not use.
        spare = [keycode for keycode in free if keycode not in keys] + [
            keycode for keycode, keysym in keys.items() if keysym not in needed
        ]
        changes = dict(zip(spare, missing))
        keys.update(changes)
        plan.append((piece, changes))
    return plan


def read_keymap(env):
    result = subprocess.run(
        ["xmodmap", "-pk"], env=env, capture_output=True, text=True, timeout=CONTROL_TIMEOUT_SEC
    )
    if result.returncode:
        raise RuntimeError("keymap unavailable")
    lowest, keymap = parse_keymap(result.stdout)
    return lowest, keymap, parse_second_groups(result.stdout)


def place_keys(changes, env):
    """Put each keysym on its key in one xmodmap run.

    A lone keysym with a case would be its lower case at level 1 and its upper case at level 2,
    so pressing the bare keycode of an É would type é. Two equal columns keep no case pair.
    """
    argv = ["xmodmap"]
    for keycode, keysym in sorted(changes.items()):
        argv += ["-e", f"keycode {keycode} = 0x{keysym:x} 0x{keysym:x}"]
    result = subprocess.run(argv, env=env, capture_output=True, timeout=CONTROL_TIMEOUT_SEC)
    if result.returncode:
        raise RuntimeError("keymap change failed")


def typing_plan(text, display, env):
    """The pieces to type, the placed keys that hold letters, and the characters to press by keycode.

    None to type text as before.
    """
    if all(ord(char) < 0x80 for char in text):
        return None
    try:
        lowest, keymap, second = read_keymap(env)
        if not keymap:
            return None
        spare = read_spare_keys(display)
        placed = PLACED_KEYS[display] if display in PLACED_KEYS else read_placed_keys(display)
        plan = plan_typing(text, lowest, keymap, placed, spare=spare)
        if plan is None:
            return None
        return plan, held_keys(keymap, placed), shadowed_characters(keymap, placed, spare, second)
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError):
        return None


def typing_runs(piece, keys, shadowed):
    """Split a piece into ("type", text) runs and ("key", [keycode, ...]) runs.

    A character in `shadowed` is pressed on the key in `keys` (keycode -> keysym) that holds it;
    xdotool takes a number as a keycode.
    """
    keycodes = {keysym: keycode for keycode, keysym in sorted(keys.items(), reverse=True)}
    runs = []
    for char in piece:
        keysym = xdotool_keysym(char)
        keycode = keycodes.get(keysym) if char in shadowed else None
        kind, value = ("key", [keycode]) if keycode else ("type", char)
        if runs and runs[-1][0] == kind:
            runs[-1] = (kind, runs[-1][1] + value)
        else:
            runs.append((kind, value))
    return runs


# The bot's typing commands. xdotool reads the text to type from stdin ("--file -").
XDOTOOL_TYPE = ("xdotool", "type", "--clearmodifiers", "--file", "-")
XDOTOOL_KEY = ("xdotool", "key", "--clearmodifiers")


def run_type_argv(argv, display, env):
    """Type with every character's key already on the keymap, so xdotool remaps nothing."""
    deadline = time.monotonic() + CONTROL_TIMEOUT_SEC
    text = argv[6]

    def run_xdotool(command, stdin=None):
        try:
            result = subprocess.run(
                command,
                env=env,
                input=None if stdin is None else stdin.encode("utf-8"),
                timeout=max(0.1, deadline - time.monotonic()),
            )
        except subprocess.TimeoutExpired as error:
            raise RuntimeError("computer action timed out") from error
        if result.returncode:
            raise RuntimeError("computer action failed")

    def type_piece(piece):
        # The text goes in on stdin, never on the command line, which is fixed; env sets DISPLAY.
        run_xdotool([*XDOTOOL_TYPE], piece)

    if all(ord(char) < 0x80 for char in text):
        # Every character is on the keyboard: the keymap is neither read nor changed.
        type_piece(text)
        return
    with keymap_lock(display):
        planned = typing_plan(text, display, env)
        plan, keys, shadowed = planned or ([(text, {})], {}, set())
        typed = 0
        for piece, changes in plan:
            if changes:
                try:
                    place_keys(changes, env)
                except (OSError, RuntimeError, subprocess.SubprocessError):
                    # Type the rest as before, in one go; never lose a character.
                    type_piece(text[typed:])
                    return
                # The keys that still held their letters when the keymap was read, and the new ones.
                keys = PLACED_KEYS[display] = {**keys, **changes}
                write_placed_keys(display, keys)
                time.sleep(KEYMAP_SETTLE_SEC)
            for kind, value in typing_runs(piece, keys, shadowed):
                if kind == "key":
                    run_xdotool([*XDOTOOL_KEY, *map(str, value)])
                else:
                    type_piece(value)
            typed += len(piece)


def is_type_argv(argv):
    return len(argv) == 7 and argv[2] == "xdotool" and argv[3] == "type"


def run_control_argv(argv, display):
    """Run a fallback control command without holding the lock forever."""
    env = child_env(display)
    if is_type_argv(argv):
        run_type_argv(argv, display, env)
        return
    if argv[control_command_index(argv)] == FOCUS_OR_LAUNCH:
        try:
            result = subprocess.run(argv, env=env, timeout=FOCUS_COMPLETION_SEC)
        except subprocess.TimeoutExpired as error:
            raise RuntimeError("computer action timed out") from error
        if result.returncode:
            raise RuntimeError("computer action failed")
        return
    if is_long_lived_control(argv):
        child = subprocess.Popen(argv, env=env, start_new_session=True)
        try:
            code = child.wait(timeout=launch_spawn_poll_sec(argv))
        except subprocess.TimeoutExpired:
            threading.Thread(target=child.wait, daemon=True).start()
            return
        if code:
            raise RuntimeError("computer action failed")
        return
    try:
        result = subprocess.run(argv, env=env, timeout=CONTROL_TIMEOUT_SEC)
    except subprocess.TimeoutExpired as error:
        raise RuntimeError("computer action timed out") from error
    if result.returncode:
        raise RuntimeError("computer action failed")


def run_computer_step(display, argv):
    """Prefer the native connection; reopen it once if that X server is gone."""
    with NATIVE_LOCK:
        source = native_capture(display)
        handled = source.act(argv) if source else 0
        if handled < 0:
            source = native_capture(display, reset=True)
            handled = source.act(argv) if source else -1
            if handled < 0:
                drop_native_capture(display)
                handled = 0
    if not handled:
        run_control_argv(argv, display)


def capture(display):
    env = child_env(display)

    def output(argv, fallback=""):
        return subprocess.run(argv, env=env, capture_output=True, text=True).stdout.strip() or fallback

    geometry = output(["xdotool", "getdisplaygeometry"], "1280 800").split()
    cursor = output(["xdotool", "getmouselocation", "--shell"])
    window = output(["xdotool", "getactivewindow"])
    title = output(["xdotool", "getwindowname", window]) if window else ""
    image = None
    width = height = damage = None
    with NATIVE_LOCK:
        source = native_capture(display)
        if source:
            try:
                encoded, width, height, damage = source.copy()
                image = subprocess.CompletedProcess([], 0, encoded, b"")
            except RuntimeError:
                source = native_capture(display, reset=True)
                if source:
                    try:
                        encoded, width, height, damage = source.copy()
                        image = subprocess.CompletedProcess([], 0, encoded, b"")
                    except RuntimeError:
                        drop_native_capture(display)
    if image is None:
        image = subprocess.run(
            ["import", "-define", "png:compression-level=3", "-window", "root", "png:-"],
            env=env,
            capture_output=True,
        )
        width, height, damage = (int(geometry[0]), int(geometry[1]), None)
    if image.returncode:
        raise RuntimeError(image.stderr.decode("utf-8", "replace") or "screen capture failed")
    fields = dict(line.split("=", 1) for line in cursor.splitlines() if "=" in line)
    return {
        "image": base64.b64encode(image.stdout).decode("ascii"),
        "mimeType": "image/png",
        "width": width,
        "height": height,
        **({"cursor": {"x": int(fields["X"]), "y": int(fields["Y"])}} if "X" in fields and "Y" in fields else {}),
        **({"activeWindow": {"id": window, **({"title": title} if title else {})}} if window else {}),
        **({"damage": damage} if damage else {}),
    }


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_POST(self):
        if self.path != "/v1/desktop" or not TOKEN or not hmac.compare_digest(
            self.headers.get("Authorization", "").removeprefix("Bearer "), TOKEN
        ):
            self.send_error(401)
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length < 0 or length > MAX_BODY_BYTES:
                raise RuntimeError("request body too large")
            body = json.loads(self.rfile.read(length))
            display = body.get("display", ":1")
            if not isinstance(display, str) or not re.fullmatch(r":[0-9]+", display):
                raise RuntimeError("invalid display")
            with display_lock(display):
                for step in body.get("steps", []):
                    if "waitMs" in step:
                        time.sleep(max(0, min(int(step["waitMs"]), 5000)) / 1000)
                        continue
                    argv = step.get("argv")
                    if not allowed_control_argv(argv, display):
                        raise RuntimeError("unsupported computer action")
                    run_computer_step(display, argv)
                settle_ms = max(0, min(int(body.get("settleMs", 0)), 5000))
                if settle_ms:
                    time.sleep(settle_ms / 1000)
                response = {"completed": len(body.get("steps", []))}
                if body.get("observe", True):
                    response["observation"] = capture(display)
            encoded = json.dumps(response, separators=(",", ":")).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(encoded)))
            self.end_headers()
            self.wfile.write(encoded)
        except Exception as error:
            encoded = json.dumps({"error": str(error)}).encode("utf-8")
            self.send_response(500)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(encoded)))
            self.end_headers()
            self.wfile.write(encoded)


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 7070), Handler).serve_forever()
