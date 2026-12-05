#!/usr/bin/env python3
"""Check x11vnc's physical keys (noVNC's QEMU extended key event) on a real display.

Run inside a container that has the patched x11vnc, Xvfb, xmodmap, xdotool and python3:

    python3 check_physical_keys.py --mode off|chords|always [--case NAME ...]

Each case gets a fresh Xvfb and x11vnc, started the way the control x11vnc is
(-xkb -forever -shared -nopw -rfbport 0 -unixsock, X11VNC_KEYMAP_SETTLE_MS=20,
an xmodmap -pke snapshot and a keymap lock). A small RFB 3.8 client sends plain and QEMU key
events over the unix socket, and a small X client records each KeyPress:
(keycode, group, modifiers, keysym in that group). Prints "ok <name>" or
"not ok <name>: <detail>" and exits non-zero on any failure.
"""

import argparse
import ctypes
import ctypes.util
import fcntl
import importlib.util
import os
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import traceback

DISPLAY_NUMBER = 7
DISPLAY = f":{DISPLAY_NUMBER}"
SETTLE = 0.35

# keysyms
XK = {
    "a": 0x61,
    "A": 0x41,
    "c": 0x63,
    "C": 0x43,
    "q": 0x71,
    "w": 0x77,
    "x": 0x78,
    "Z": 0x5A,
    "z": 0x7A,
    "1": 0x31,
    "minus": 0x2D,
    "plus": 0x2B,
    "slash": 0x2F,
    "apostrophe": 0x27,
    "ampersand": 0x26,
    "at": 0x40,
    "aogonek": 0x1B1,
    "EuroSign": 0x20AC,
    "hebrew_bet": 0xCE1,
    "hebrew_shin": 0xCF9,
    "Cyrillic_ef": 0x6C6,
    "Cyrillic_EF": 0x6E6,
    "U0131": 0x1000131,  # dotless i, whose upper case in Xlib is the Unicode keysym of 'I'
    "space": 0x20,
    "comma": 0x2C,
    "F5": 0xFFC2,
    "Left": 0xFF51,
    "KP_1": 0xFFB1,
    "KP_End": 0xFF9C,
    "Num_Lock": 0xFF7F,
    "Shift_L": 0xFFE1,
    "Shift_R": 0xFFE2,
    "Control_L": 0xFFE3,
    "Caps_Lock": 0xFFE5,
    "ISO_Level3_Shift": 0xFE03,
}
ShiftMask, LockMask, ControlMask = 1, 2, 4
Mod1Mask, Mod2Mask, Mod4Mask, Mod5Mask = 8, 16, 64, 128


def is_modifier_keysym(ks):
    return 0xFFE1 <= ks <= 0xFFEE or 0xFE01 <= ks <= 0xFE13 or ks in (0xFF7E, 0xFF7F, 0xFF14)


# ---------------------------------------------------------------- X recorder


class XKeyEvent(ctypes.Structure):
    _fields_ = [
        ("type", ctypes.c_int),
        ("serial", ctypes.c_ulong),
        ("send_event", ctypes.c_int),
        ("display", ctypes.c_void_p),
        ("window", ctypes.c_ulong),
        ("root", ctypes.c_ulong),
        ("subwindow", ctypes.c_ulong),
        ("time", ctypes.c_ulong),
        ("x", ctypes.c_int),
        ("y", ctypes.c_int),
        ("x_root", ctypes.c_int),
        ("y_root", ctypes.c_int),
        ("state", ctypes.c_uint),
        ("keycode", ctypes.c_uint),
        ("same_screen", ctypes.c_int),
    ]


class XEvent(ctypes.Union):
    _fields_ = [("type", ctypes.c_int), ("xkey", XKeyEvent), ("pad", ctypes.c_long * 24)]


class XkbStateRec(ctypes.Structure):
    _fields_ = [
        ("group", ctypes.c_ubyte),
        ("locked_group", ctypes.c_ubyte),
        ("base_group", ctypes.c_ushort),
        ("latched_group", ctypes.c_ushort),
        ("mods", ctypes.c_ubyte),
        ("base_mods", ctypes.c_ubyte),
        ("latched_mods", ctypes.c_ubyte),
        ("locked_mods", ctypes.c_ubyte),
        ("compat_state", ctypes.c_ubyte),
        ("grab_mods", ctypes.c_ubyte),
        ("compat_grab_mods", ctypes.c_ubyte),
        ("lookup_mods", ctypes.c_ubyte),
        ("compat_lookup_mods", ctypes.c_ubyte),
        ("ptr_buttons", ctypes.c_ushort),
    ]


KeyPress, KeyRelease, MappingNotify = 2, 3, 34
XkbUseCoreKbd = 0x0100
XkbAllClientInfoMask = 0x07  # key types, key syms, modifier map

X = ctypes.CDLL(ctypes.util.find_library("X11") or "libX11.so.6")
X.XOpenDisplay.restype = ctypes.c_void_p
X.XOpenDisplay.argtypes = [ctypes.c_char_p]
X.XDefaultRootWindow.restype = ctypes.c_ulong
X.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
X.XCreateSimpleWindow.restype = ctypes.c_ulong
X.XCreateSimpleWindow.argtypes = [ctypes.c_void_p, ctypes.c_ulong] + [ctypes.c_int] * 2 + [ctypes.c_uint] * 3 + [ctypes.c_ulong] * 2
X.XSelectInput.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_long]
X.XMapRaised.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
X.XSetInputFocus.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_ulong]
X.XSync.argtypes = [ctypes.c_void_p, ctypes.c_int]
X.XPending.argtypes = [ctypes.c_void_p]
X.XNextEvent.argtypes = [ctypes.c_void_p, ctypes.POINTER(XEvent)]
X.XRefreshKeyboardMapping.argtypes = [ctypes.c_void_p]
X.XkbGetMap.restype = ctypes.c_void_p
X.XkbGetMap.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_uint]
X.XkbFreeKeyboard.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int]
X.XkbTranslateKeyCode.argtypes = [ctypes.c_void_p, ctypes.c_ubyte, ctypes.c_uint, ctypes.POINTER(ctypes.c_uint), ctypes.POINTER(ctypes.c_ulong)]
X.XkbGetState.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.POINTER(XkbStateRec)]
X.XQueryKeymap.argtypes = [ctypes.c_void_p, ctypes.c_char_p]
X.XKeysymToKeycode.restype = ctypes.c_ubyte
X.XKeysymToKeycode.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
X.XConvertCase.argtypes = [ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_ulong)]
X.XCloseDisplay.argtypes = [ctypes.c_void_p]


class Recorder:
    """Records each KeyPress and KeyRelease on a focused window."""

    def __init__(self):
        self.dpy = X.XOpenDisplay(DISPLAY.encode())
        if not self.dpy:
            raise RuntimeError("cannot open display")
        root = X.XDefaultRootWindow(self.dpy)
        self.win = X.XCreateSimpleWindow(self.dpy, root, 0, 0, 200, 200, 0, 0, 0)
        X.XSelectInput(self.dpy, self.win, (1 << 0) | (1 << 1) | (1 << 17))  # KeyPress, KeyRelease, StructureNotify
        X.XMapRaised(self.dpy, self.win)
        X.XSync(self.dpy, 0)
        time.sleep(0.2)
        X.XSetInputFocus(self.dpy, self.win, 2, 0)  # RevertToParent, CurrentTime
        X.XSync(self.dpy, 0)
        # libX11 asks for key map changes when it first loads its XKB map; until then the server
        # sends this client no MappingNotify at all, so load it now, as any application has
        X.XKeysymToKeycode(self.dpy, XK["a"])
        X.XSync(self.dpy, 0)
        self.xkb = None
        self._fetch_map()
        self.mapping_notify = 0
        self._presses = []
        self._releases = []
        self._drain()
        self._presses.clear()
        self._releases.clear()

    def _fetch_map(self):
        """Fetch the server's key map afresh.

        libX11's own copy (XkbLookupKeySym, XkbKeycodeToKeysym) missed the keysym x11vnc put
        on a spare key while Control was down, and no MappingNotify reached the recorder, so
        it keeps its own copy, fetched at the start and on every drain.
        """
        xkb = X.XkbGetMap(self.dpy, XkbAllClientInfoMask, XkbUseCoreKbd)
        if not xkb:
            raise RuntimeError("XkbGetMap failed")
        if self.xkb:
            X.XkbFreeKeyboard(self.xkb, 0, 1)
        self.xkb = xkb

    def translate(self, keycode, state):
        """(keysym, consumed modifiers) of keycode with state (modifiers and group bits)."""
        mods_rtrn = ctypes.c_uint()
        ks = ctypes.c_ulong()
        X.XkbTranslateKeyCode(self.xkb, keycode, state, ctypes.byref(mods_rtrn), ctypes.byref(ks))
        return ks.value, mods_rtrn.value

    def lookup(self, keycode, state):
        """The keysym of keycode with state (modifiers and group bits) in the recorder's map."""
        return self.translate(keycode, state)[0]

    def text_sym(self, keycode, group, mods):
        """The keysym an application types (XLookupString): upper case when Lock is on and unused."""
        ks, used = self.translate(keycode, mods | (group & 3) << 13)
        if mods & ~used & LockMask:
            lower, upper = ctypes.c_ulong(), ctypes.c_ulong()
            X.XConvertCase(ks, ctypes.byref(lower), ctypes.byref(upper))
            ks = upper.value
        return ks

    def filled(self, keycode):
        """Whether keycode has a second group of its own (a one-group key wraps to group 1)."""
        return self.level1(keycode, 1) != self.level1(keycode, 0)

    def _drain(self):
        X.XSync(self.dpy, 0)
        self._fetch_map()
        ev = XEvent()
        while X.XPending(self.dpy):
            X.XNextEvent(self.dpy, ctypes.byref(ev))
            if ev.type == MappingNotify:
                self.mapping_notify += 1
                X.XRefreshKeyboardMapping(ctypes.byref(ev))
            elif ev.type in (KeyPress, KeyRelease):
                k = ev.xkey
                group = (k.state >> 13) & 3
                rec = (k.keycode, group, k.state & 0xFF, self.lookup(k.keycode, k.state))
                (self._presses if ev.type == KeyPress else self._releases).append(rec)

    def presses(self, wait=SETTLE):
        """The KeyPresses (keycode, group, mods, keysym) since the last call."""
        time.sleep(wait)
        self._drain()
        out, self._presses = self._presses, []
        return out

    def releases(self):
        """The KeyReleases since the last call (call presses() first to settle)."""
        self._drain()
        out, self._releases = self._releases, []
        return out

    def state(self):
        st = XkbStateRec()
        X.XkbGetState(self.dpy, XkbUseCoreKbd, ctypes.byref(st))
        return st

    def group(self):
        return self.state().group

    def level1(self, keycode, group=0):
        """The keysym of keycode in group with no modifiers (level 1 in every key type here)."""
        return self.lookup(keycode, (group & 3) << 13)

    def keycode_of(self, keysym):
        return X.XKeysymToKeycode(self.dpy, keysym)

    def keys_down(self):
        buf = ctypes.create_string_buffer(32)
        X.XQueryKeymap(self.dpy, buf)
        return [i * 8 + b for i, c in enumerate(buf.raw) for b in range(8) if c >> b & 1]

    def close(self):
        if self.xkb:
            X.XkbFreeKeyboard(self.xkb, 0, 1)
            self.xkb = None
        X.XCloseDisplay(self.dpy)


# ---------------------------------------------------------------- RFB client


class Rfb:
    """A small RFB 3.8 client over x11vnc's -unixsock, security type None."""

    def __init__(self, path, encodings=(-258, 0)):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.connect(path)
        self.sock.settimeout(10)
        version = self._read(12)
        if not version.startswith(b"RFB 003."):
            raise RuntimeError(f"bad version {version!r}")
        self.sock.sendall(b"RFB 003.008\n")
        count = self._read(1)[0]
        if count == 0:
            raise RuntimeError("server refused: " + self._read(struct.unpack(">I", self._read(4))[0]).decode())
        types = self._read(count)
        if 1 not in types:
            raise RuntimeError(f"no security type None in {list(types)}")
        self.sock.sendall(b"\x01")
        if struct.unpack(">I", self._read(4))[0] != 0:
            raise RuntimeError("security failed")
        self.sock.sendall(b"\x01")  # shared
        _w, _h = struct.unpack(">HH", self._read(4))
        self._read(16)
        self._read(struct.unpack(">I", self._read(4))[0])
        self.rect_encodings = []
        self.closed = False
        self.sock.settimeout(None)
        self.reader = threading.Thread(target=self._reader, daemon=True)
        self.reader.start()
        self.sock.sendall(struct.pack(">BxH", 2, len(encodings)) + b"".join(struct.pack(">i", e) for e in encodings))

    def _read(self, n):
        out = b""
        while len(out) < n:
            chunk = self.sock.recv(n - len(out))
            if not chunk:
                raise EOFError("connection closed")
            out += chunk
        return out

    def _reader(self):
        try:
            while True:
                t = self._read(1)[0]
                if t == 0:
                    nrects = struct.unpack(">xH", self._read(3))[0]
                    for _ in range(nrects):
                        _x, _y, w, h, enc = struct.unpack(">HHHHi", self._read(12))
                        self.rect_encodings.append(enc)
                        if enc == 0 and w and h:
                            self._read(w * h * 4)
                elif t == 2:
                    pass
                elif t == 3:
                    self._read(3)
                    self._read(struct.unpack(">I", self._read(4))[0])
                else:
                    break
        except Exception:
            pass
        self.closed = True

    def confirmed(self, timeout=1.0):
        end = time.time() + timeout
        while time.time() < end:
            if -258 in self.rect_encodings:
                return True
            time.sleep(0.02)
        return -258 in self.rect_encodings

    def key(self, keysym, down):
        self.sock.sendall(struct.pack(">BBxxI", 4, 1 if down else 0, keysym))

    def qemu(self, keysym, qnum, down):
        self.sock.sendall(struct.pack(">BBHII", 255, 0, 1 if down else 0, keysym, qnum))

    def tap(self, keysym, qnum=None):
        if qnum is None:
            self.key(keysym, True)
            self.key(keysym, False)
        else:
            self.qemu(keysym, qnum, True)
            self.qemu(keysym, qnum, False)

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass


# ---------------------------------------------------------------- environment


class Env:
    def __init__(self, mode, workdir):
        self.mode = mode
        self.dir = workdir
        self.sock = os.path.join(workdir, f"vnc-{DISPLAY_NUMBER}.sock")
        self.log = os.path.join(workdir, "x11vnc.log")
        self.snapshot = os.path.join(workdir, f"keymap-original-{DISPLAY_NUMBER}")
        self.lock = os.path.join(workdir, f"keymap-lock-{DISPLAY_NUMBER}")
        self.args = []
        self.xvfb = None
        self.x11vnc = None

    def start(self, extra_env=None, args=()):
        self.args = list(args)
        for path in (f"/tmp/.X11-unix/X{DISPLAY_NUMBER}", f"/tmp/.X{DISPLAY_NUMBER}-lock", self.sock):
            if os.path.exists(path):
                os.unlink(path)
        self.xvfb = subprocess.Popen(
            ["Xvfb", DISPLAY, "-screen", "0", "1024x768x24", "-nolisten", "tcp"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        for _ in range(100):
            if os.path.exists(f"/tmp/.X11-unix/X{DISPLAY_NUMBER}"):
                break
            time.sleep(0.05)
        os.environ["DISPLAY"] = DISPLAY
        with open(self.snapshot, "w") as snap:
            subprocess.run(["xmodmap", "-display", DISPLAY, "-pke"], stdout=snap, check=True)
        self.start_x11vnc(extra_env)

    def start_x11vnc(self, extra_env=None):
        env = dict(os.environ)
        env["X11VNC_PHYSICAL_KEYS"] = self.mode
        env["X11VNC_PHYSICAL_KEYS_SNAPSHOT"] = self.snapshot
        env["X11VNC_KEYMAP_SETTLE_MS"] = "20"
        env["X11VNC_KEYMAP_LOCK"] = self.lock
        env.update(extra_env or {})
        with open(self.log, "a") as log:
            self.x11vnc = subprocess.Popen(
                ["x11vnc", "-display", DISPLAY, "-xkb", "-forever", "-shared", "-nopw", "-rfbport", "0",
                 "-unixsock", self.sock, "-ncache", "0", "-wait", "5", "-defer", "5", *self.args],
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=log,
                stderr=subprocess.STDOUT,
            )
        for _ in range(200):
            if os.path.exists(self.sock):
                break
            if self.x11vnc.poll() is not None:
                raise RuntimeError("x11vnc exited: " + self.log_tail())
            time.sleep(0.05)
        else:
            raise RuntimeError("no x11vnc socket: " + self.log_tail())
        time.sleep(0.3)

    def log_tail(self, n=15):
        try:
            with open(self.log, errors="replace") as log:
                return " | ".join(line.rstrip() for line in log.readlines()[-n:])
        except OSError:
            return ""

    def log_lines(self, text):
        """The lines of x11vnc's log that contain text."""
        with open(self.log, errors="replace") as log:
            return [line.rstrip() for line in log if text in line]

    def key_line(self, keycode):
        out = subprocess.run(["xmodmap", "-display", DISPLAY, "-pke"], capture_output=True, text=True).stdout
        return next((line.strip() for line in out.splitlines() if line.split()[1:2] == [str(keycode)]), "")

    def xmodmap(self, *args):
        subprocess.run(["xmodmap", "-display", DISPLAY, *args], check=True)

    def xdotool(self, *args):
        subprocess.run(["xdotool", *args], check=True, env=dict(os.environ, DISPLAY=DISPLAY))

    def stop(self):
        for proc in (self.x11vnc, self.xvfb):
            if proc and proc.poll() is None:
                proc.send_signal(signal.SIGTERM)
                try:
                    proc.wait(5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()


ENV = None


class Fail(Exception):
    pass


def expect(cond, detail):
    if not cond:
        raise Fail(detail)


def fmt(presses):
    return "[" + ", ".join(f"({kc},{g},{m:#x},{ks:#x})" for kc, g, m, ks in presses) + "]"


def typed(presses):
    """The presses that are not modifier keys."""
    return [p for p in presses if not is_modifier_keysym(p[3])]


def keysym_path(presses, keysym, not_keycode):
    """One press of keysym with Control, on a key other than not_keycode."""
    if len(presses) != 1:
        return False
    kc, _g, mods, ks = presses[0]
    return kc != not_keycode and bool(mods & ControlMask) and ks == keysym


def ctrl_qemu(rfb, keysym, qnum):
    rfb.key(XK["Control_L"], True)
    rfb.tap(keysym, qnum)
    rfb.key(XK["Control_L"], False)


def expect_group1_path(downs):
    """x11vnc's -debug_keyboard log shows each (qnum, keysym, keycode) press went physically in group 1.

    The keysym path lands on the same key for these, so only the log tells the two apart.
    """
    lines = ENV.log_lines("physkeys: down qnum")
    for qnum, keysym, keycode in downs:
        want = f"physkeys: down qnum {qnum:#x} keysym {keysym:#x} path 1 keycode {keycode}"
        expect(any(line.endswith(want) for line in lines), f"no '{want}' in the log: {lines[-4:]}")


def load_control():
    """control.py from beside this script, with its keymap files in this case's folder."""
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "control.py")
    spec = importlib.util.spec_from_file_location("rakazo_control", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.KEYMAP_ORIGINAL = os.path.join(ENV.dir, "keymap-original-{}")
    module.KEYMAP_PLACED = os.path.join(ENV.dir, "keymap-placed-{}")
    module.KEYMAP_LOCK = os.path.join(ENV.dir, "keymap-lock-{}")
    return module


# ---------------------------------------------------------------- cases


def case_off_never_confirms(rfb, rec):
    expect(not rfb.confirmed(1.0), "x11vnc confirmed -258 in mode off")
    rfb.tap(XK["a"])
    got = rec.presses()
    expect(got == [(38, 0, 0, XK["a"])], f"plain 'a' gave {fmt(got)}")


def case_chords_confirms(rfb, rec):
    expect(rfb.confirmed(1.0), f"no -258 rect (saw {rfb.rect_encodings}); log: {ENV.log_tail()}")
    with open(ENV.log, errors="replace") as log:
        text = log.read()
    expect(f"physical keys: {ENV.mode}" in text, "x11vnc did not log the mode")
    expect("no keymap snapshot" not in text, "x11vnc did not read the snapshot")


def case_hebrew_ctrl_c(rfb, rec):
    ctrl_qemu(rfb, XK["hebrew_bet"], 0x2E)
    got = typed(rec.presses())
    expect(got == [(54, 0, ControlMask, XK["c"])], f"Ctrl+bet gave {fmt(got)}")


def case_hebrew_ctrl_q_w(rfb, rec):
    ctrl_qemu(rfb, XK["slash"], 0x10)
    ctrl_qemu(rfb, XK["apostrophe"], 0x11)
    got = typed(rec.presses())
    expect(got == [(24, 0, ControlMask, XK["q"]), (25, 0, ControlMask, XK["w"])], f"gave {fmt(got)}")


def case_azerty_ctrl_a(rfb, rec):
    ctrl_qemu(rfb, XK["a"], 0x10)
    got = typed(rec.presses())
    expect(got == [(38, 0, ControlMask, XK["a"])], f"Ctrl+('a', KeyQ) gave {fmt(got)}")


def case_azerty_ctrl_1(rfb, rec):
    ctrl_qemu(rfb, XK["ampersand"], 0x02)
    got = typed(rec.presses())
    expect(got == [(10, 0, ControlMask, XK["1"])], f"Ctrl+('&', Digit1) gave {fmt(got)}")


def case_german_ctrl_minus_plus(rfb, rec):
    ctrl_qemu(rfb, XK["minus"], 0x35)
    ctrl_qemu(rfb, XK["plus"], 0x1B)
    got = typed(rec.presses())
    expect([p[3] for p in got] == [XK["minus"], XK["plus"]], f"gave {fmt(got)}")
    expect([p[0] for p in got] == [20, 21], f"keycodes {fmt(got)}")
    expect(all(p[2] & ControlMask for p in got), f"no Control in {fmt(got)}")


def case_capslock_ctrl_c(rfb, rec):
    rfb.tap(XK["Caps_Lock"])
    rec.presses()
    expect(rec.state().locked_mods & LockMask, "Caps Lock did not lock")
    ctrl_qemu(rfb, XK["C"], 0x2E)
    ctrl_qemu(rfb, XK["hebrew_bet"], 0x2E)
    all_presses = rec.presses()
    got = typed(all_presses)
    expect([(kc, g) for kc, g, _m, _ks in got] == [(54, 0), (54, 0)], f"gave {fmt(all_presses)}")
    for kc, g, mods, _ks in got:
        expect(mods & ControlMask and not mods & ShiftMask, f"mods {mods:#x} in {fmt(all_presses)}")
        # under Lock X itself reports 'C'; the key and level are the plain 'c'
        expect(rec.level1(kc, g) == XK["c"], f"keycode {kc} is not c")
    shifts = [p for p in all_presses if p[3] in (XK["Shift_L"], XK["Shift_R"]) or p[0] in (50, 62)]
    expect(not shifts, f"Shift pressed: {fmt(all_presses)}")


def case_hebrew_ctrl_shift_z(rfb, rec):
    rfb.key(XK["Control_L"], True)
    rfb.key(XK["Shift_L"], True)
    rfb.tap(XK["Z"], 0x2C)
    all_presses = rec.presses()
    releases = rec.releases()
    rfb.key(XK["Shift_L"], False)
    rfb.key(XK["Control_L"], False)
    rec.presses()
    expect([p[0] for p in all_presses] == [37, 50, 52], f"presses {fmt(all_presses)}")
    expect(all_presses[-1] == (52, 0, ControlMask | ShiftMask, XK["Z"]), f"gave {fmt(all_presses)}")
    expect([r[0] for r in releases] == [52], f"releases before Shift up {fmt(releases)}")


def case_altgr_merged_is_typing(rfb, rec):
    rfb.qemu(XK["ISO_Level3_Shift"], 0xB8, True)
    rfb.tap(XK["aogonek"], 0x1E)
    rfb.tap(XK["at"], 0x10)
    rfb.tap(XK["EuroSign"], 0x12)
    rfb.qemu(XK["ISO_Level3_Shift"], 0xB8, False)
    all_presses = rec.presses()
    got = typed(all_presses)
    expect([p[3] for p in got] == [XK["aogonek"], XK["at"], XK["EuroSign"]], f"gave {fmt(all_presses)}")
    expect(not any(p[2] & ControlMask for p in all_presses), f"Control in {fmt(all_presses)}")
    expect(not any(p[0] == 108 for p in all_presses), f"keycode 108 in {fmt(all_presses)}")
    if ENV.mode == "always":
        # typing: ą and € are on no key, so on their own keys' group 2; '@' is on the US layout, by keysym
        expect([p[:2] for p in (got[0], got[2])] == [(38, 1), (26, 1)], f"ą and € gave {fmt(got)}")
        expect(got[1][0] != 24 and got[1][1] == 0, f"@ gave {fmt(got)}")
    else:
        expect(not any(p[0] in (38, 24, 26) for p in got), f"physical key in {fmt(got)}")


def case_altgr_with_ctrl_is_typing(rfb, rec):
    # Ctrl held, then AltGr: AltGr+Q is '@' (German, Polish), typing and not Ctrl+Q
    rfb.key(XK["Control_L"], True)
    rfb.qemu(XK["ISO_Level3_Shift"], 0xB8, True)
    rfb.tap(XK["at"], 0x10)
    all_presses = rec.presses()
    rfb.qemu(XK["ISO_Level3_Shift"], 0xB8, False)
    rfb.key(XK["Control_L"], False)
    rec.presses()
    got = typed(all_presses)
    expect([p[3] for p in got] == [XK["at"]], f"gave {fmt(all_presses)}")
    expect(not any(p[0] in (24, 108) for p in all_presses), f"keycode 24 or 108 in {fmt(all_presses)}")


def case_modifiers_by_keysym(rfb, rec):
    # with Control held a modifier's own key would count as a shortcut key; modifiers go by keysym
    rfb.key(XK["Control_L"], True)
    rec.presses()
    # Shift_L with ShiftRight's code: the keysym path presses Shift_L's key, 50, not 62
    rfb.tap(XK["Shift_L"], 0x36)
    shift = rec.presses()
    # ISO_Level3_Shift with AltRight's code: its own key, never 108 (Alt_R in the US map)
    rfb.tap(XK["ISO_Level3_Shift"], 0xB8)
    altgr = rec.presses()
    rfb.key(XK["Control_L"], False)
    rec.presses()
    expect([p[0] for p in shift] == [50], f"Ctrl + (Shift_L, ShiftRight) gave {fmt(shift)}")
    lvl3 = rec.keycode_of(XK["ISO_Level3_Shift"])
    expect(lvl3 not in (0, 108), f"ISO_Level3_Shift is on keycode {lvl3}")
    expect([p[0] for p in altgr] == [lvl3], f"Ctrl + (ISO_Level3_Shift, AltRight) gave {fmt(altgr)}, want {lvl3}")


def case_unsafe_key_keysym_path(rfb, rec):
    # IntlRo (0x73) is keycode 97, empty in the starting keymap: even a chord goes by keysym
    expect(rec.level1(97) == 0, f"keycode 97 is {rec.level1(97):#x}, not empty")
    ctrl_qemu(rfb, XK["hebrew_bet"], 0x73)
    got = typed(rec.presses())
    expect(keysym_path(got, XK["hebrew_bet"], 97),
           f"Ctrl + (bet, IntlRo) gave {fmt(got)}, map {[ENV.key_line(p[0]) for p in got]}; log: {ENV.log_tail(8)}")


def case_unsafe_changed_key_keysym_path(rfb, rec):
    # KeyA (keycode 38) changed behind x11vnc after the snapshot: not safe, so the chord goes by keysym
    ENV.xmodmap("-e", "keycode 38 = x X")
    rec.presses()
    expect(rec.level1(38) == XK["x"], f"keycode 38 is {rec.level1(38):#x} after xmodmap")
    ctrl_qemu(rfb, XK["hebrew_shin"], 0x1E)
    got = typed(rec.presses())
    expect(keysym_path(got, XK["hebrew_shin"], 38),
           f"Ctrl + (shin, KeyA) gave {fmt(got)}, map {[ENV.key_line(p[0]) for p in got]}; log: {ENV.log_tail(8)}")


def case_chords_leaves_typing(rfb, rec):
    rfb.tap(XK["hebrew_shin"], 0x1E)
    got = rec.presses()
    expect(len(got) == 1 and got[0][0] != 38 and got[0][1:] == (0, 0, XK["hebrew_shin"]), f"shin gave {fmt(got)}")


def case_release_same_path(rfb, rec):
    rfb.key(XK["Control_L"], True)
    rfb.qemu(XK["hebrew_bet"], 0x2E, True)
    rfb.key(XK["Control_L"], False)
    rfb.qemu(XK["hebrew_bet"], 0x2E, False)
    got = typed(rec.presses())
    releases = [r for r in rec.releases() if not is_modifier_keysym(r[3])]
    expect([p[0] for p in got] == [54], f"press {fmt(got)}")
    expect([r[0] for r in releases] == [54], f"release {fmt(releases)}")
    expect(not rec.keys_down(), f"keys still down: {rec.keys_down()}")


def case_repeat_into_chord_keeps_path(rfb, rec):
    # bet held, then Ctrl: the repeat and the release go the way the first press went
    rfb.qemu(XK["hebrew_bet"], 0x2E, True)
    rfb.key(XK["Control_L"], True)
    rfb.qemu(XK["hebrew_bet"], 0x2E, True)
    rfb.key(XK["Control_L"], False)
    rfb.qemu(XK["hebrew_bet"], 0x2E, False)
    got = typed(rec.presses())
    # x11vnc may drop the repeated down; every press is on the one key
    expect(got and len({p[0] for p in got}) == 1, f"presses {fmt(got)}")
    expect(not rec.keys_down(), f"keys still down: {rec.keys_down()} after {fmt(got)}")


def case_stale_ctrl_not_trusted(rfb, rec):
    rfb.key(XK["Control_L"], True)
    rec.presses()
    ENV.xdotool("keyup", "Control_L")
    rec.presses()
    rfb.tap(XK["hebrew_bet"], 0x2E)
    got = typed(rec.presses())
    rfb.key(XK["Control_L"], False)
    if ENV.mode == "always":
        # typing, not a chord: bet on its own key's group 2
        expect(got == [(54, 1, 0, XK["hebrew_bet"])], f"bet after a stale Ctrl gave {fmt(got)}")
    else:
        expect(len(got) == 1 and got[0][0] != 54 and got[0][2] & ControlMask == 0 and got[0][3] == XK["hebrew_bet"],
               f"bet after a stale Ctrl gave {fmt(got)}")


# ---------------------------------------------------------------- always: plain typing


def shin_on_key_a(rfb, rec):
    """Type ש on KeyA, which must go to keycode 38 in group 2."""
    rfb.tap(XK["hebrew_shin"], 0x1E)
    got = rec.presses()
    expect(got == [(38, 1, 0, XK["hebrew_shin"])], f"shin on KeyA gave {fmt(got)}; log: {ENV.log_tail(6)}")


def case_hebrew_shin_group2(rfb, rec):
    rfb.tap(XK["hebrew_shin"], 0x1E)
    got = rec.presses()
    releases = rec.releases()
    expect(got == [(38, 1, 0, XK["hebrew_shin"])], f"shin on KeyA gave {fmt(got)}; log: {ENV.log_tail(6)}")
    expect([r[:2] for r in releases] == [(38, 1)], f"release {fmt(releases)}")
    expect(rec.group() == 0, f"group {rec.group() + 1} after the release")
    expect(not rec.keys_down(), f"keys still down: {rec.keys_down()}")


def case_us_typing_group1(rfb, rec):
    rfb.tap(XK["a"], 0x1E)
    small = rec.presses()
    rfb.key(XK["Shift_L"], True)
    rec.presses()
    rfb.tap(XK["A"], 0x1E)
    big = rec.presses()
    rfb.key(XK["Shift_L"], False)
    rec.presses()
    expect(small == [(38, 0, 0, XK["a"])], f"'a' gave {fmt(small)}")
    expect(big == [(38, 0, ShiftMask, XK["A"])], f"Shift + 'A' gave {fmt(big)}")
    expect(not rec.filled(38), f"KeyA filled: {ENV.key_line(38)}")
    expect_group1_path([(0x1E, XK["a"], 38), (0x1E, XK["A"], 38)])


def case_russian_case_exact(rfb, rec):
    ef, EF = XK["Cyrillic_ef"], XK["Cyrillic_EF"]
    lock = rec.state().locked_mods & LockMask
    steps = [
        # (how the Lock state got there, Lock on the computer, keysym sent, Shift held)
        ("lock off", False, ef, False),
        ("lock off", False, EF, True),
        ("lock on, in step", True, EF, False),
        ("lock on, in step", True, ef, True),
        ("lock off, out of step", False, EF, False),
        ("lock off, out of step", False, ef, True),
        ("lock on, out of step", True, ef, False),
        ("lock on, out of step", True, EF, True),
    ]
    bad = []
    for label, want_lock, keysym, shift in steps:
        if bool(lock) != want_lock:
            if "out of step" in label:
                ENV.xdotool("key", "Caps_Lock")  # behind x11vnc's back
            else:
                rfb.tap(XK["Caps_Lock"])
            rec.presses()
            lock = rec.state().locked_mods & LockMask
            expect(bool(lock) == want_lock, f"{label}: Lock is {bool(lock)}")
        if shift:
            rfb.key(XK["Shift_L"], True)
            rec.presses()
        rfb.tap(keysym, 0x1E)
        got = typed(rec.presses())
        if shift:
            rfb.key(XK["Shift_L"], False)
            rec.presses()
        text = [rec.text_sym(kc, g, m) for kc, g, m, _ks in got]
        if [p[:2] for p in got] != [(38, 1)] or [p[3] for p in got] != [keysym] or text != [keysym]:
            bad.append(f"{label}, {'Shift + ' if shift else ''}{keysym:#x}: {fmt(got)} typed {[hex(t) for t in text]}")
    expect(not bad, "; ".join(bad) + f"; KeyA: {ENV.key_line(38)}")
    expect(rec.group() == 0, f"group {rec.group() + 1} at the end")


def case_dead_key_dropped(rfb, rec):
    rfb.tap(0, 0x28)
    got = rec.presses()
    expect(got == [], f"a keysym-0 press gave {fmt(got)}")
    expect(not rec.filled(48), f"Quote filled: {ENV.key_line(48)}")


def case_space_digits_fkeys_arrows(rfb, rec):
    keys = [(XK["space"], 0x39, 65), (XK["1"], 0x02, 10), (XK["F5"], 0x3F, 71), (XK["Left"], 0xCB, 113)]
    for keysym, qnum, _kc in keys:
        rfb.tap(keysym, qnum)
    got = rec.presses()
    expect(got == [(kc, 0, 0, keysym) for keysym, _q, kc in keys], f"gave {fmt(got)}")
    expect(not any(rec.filled(kc) for _ks, _q, kc in keys), "a key was filled")
    expect_group1_path([(qnum, keysym, kc) for keysym, qnum, kc in keys])


def case_phone_letter_after_fill(rfb, rec):
    shin_on_key_a(rfb, rec)
    # x11vnc rebuilds its key tables from MappingNotify about once a second: wait for KeyA's group 2 there
    time.sleep(2.5)
    rfb.tap(XK["hebrew_shin"])
    got = rec.presses()
    expect(len(got) == 1 and got[0][0] != 38 and got[0][1:] == (0, 0, XK["hebrew_shin"]),
           f"a keysym-only shin gave {fmt(got)}")


def case_shared_punct_not_filled(rfb, rec):
    rfb.tap(XK["slash"], 0x10)
    got = rec.presses()
    expect(got == [(61, 0, 0, XK["slash"])], f"('/', KeyQ) gave {fmt(got)}")
    expect(not rec.filled(24), f"KeyQ filled: {ENV.key_line(24)}")


def case_bot_after_hebrew(rfb, rec):
    shin_on_key_a(rfb, rec)
    ENV.xdotool("type", "/,")
    got = rec.presses()
    expect(got == [(61, 0, 0, XK["slash"]), (59, 0, 0, XK["comma"])], f"xdotool type '/,' gave {fmt(got)}")
    expect(rec.group() == 0, f"group {rec.group() + 1} at the end")


def case_bot_types_filled_letter_on_its_own_key(rfb, rec):
    # x11vnc's ש in KeyA's group 2 is the lowest key xdotool finds for ש: the control service's
    # typing must press the key it placed ש on, in group 1, and never x11vnc's fill
    shin_on_key_a(rfb, rec)
    control = load_control()
    expect(control.KEYSYM_TO_UTF32, "no libxkbcommon: control.py cannot read hebrew_shin as ש")
    control.run_control_argv(["env", f"DISPLAY={DISPLAY}", "xdotool", "type", "--clearmodifiers", "--", "ש"], DISPLAY)
    got = typed(rec.presses())
    expect(len(got) == 1 and got[0][0] != 38 and got[0][1] == 0 and control.keysym_character(got[0][3]) == "ש",
           f"the bot's ש gave {fmt(got)}; KeyA: {ENV.key_line(38)}")
    expect(rec.group() == 0, f"group {rec.group() + 1} at the end")


def case_foreign_second_group_kept(rfb, rec):
    # KeyA's group 2 was x11vnc's, then a keymap change gave KeyA a second group of its own
    shin_on_key_a(rfb, rec)
    ENV.xmodmap("-e", "keycode 38 = a A Cyrillic_ef Cyrillic_EF")
    rec.presses()
    expect(rec.level1(38, 1) == XK["Cyrillic_ef"], f"KeyA's group 2 is {rec.level1(38, 1):#x} after xmodmap")
    rfb.tap(XK["hebrew_shin"], 0x1E)
    got = rec.presses()
    expect(rec.level1(38, 1) == XK["Cyrillic_ef"], f"KeyA's group 2 was overwritten: {ENV.key_line(38)}")
    expect(len(got) == 1 and got[0][0] != 38 and got[0][1:] == (0, 0, XK["hebrew_shin"]),
           f"shin gave {fmt(got)}")


def case_case_partner_on_layout_by_keysym(rfb, rec):
    # ı's upper case in Xlib is 'I', which KeyI has: group 2 must never get it, so ı goes by keysym
    rfb.tap(XK["U0131"], 0x17)
    got = rec.presses()
    expect(len(got) == 1 and got[0][0] != 31 and got[0][1:] == (0, 0, XK["U0131"]), f"ı on KeyI gave {fmt(got)}")
    expect(not rec.filled(31), f"KeyI filled: {ENV.key_line(31)}")


def case_no_keyboard_input_no_fill(rfb, rec):
    # -input M: the client may move the mouse only; its key press changes no key
    rfb.tap(XK["hebrew_shin"], 0x1E)
    got = rec.presses()
    expect(got == [], f"shin from a client without keyboard input gave {fmt(got)}")
    expect(not rec.filled(38), f"KeyA filled: {ENV.key_line(38)}")


def case_multiptr_not_confirmed(rfb, rec):
    # -multiptr: each client types on its own keyboard device, whose group x11vnc does not lock
    expect(not rfb.confirmed(1.0), "x11vnc confirmed -258 with -multiptr")
    expect(ENV.log_lines("physical keys need"), f"no 'physical keys need' line: {ENV.log_tail(6)}")


def lock_held(path):
    with open(path, "a") as f:
        try:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return True
        fcntl.flock(f, fcntl.LOCK_UN)
        return False


def case_fill_waits_for_bot_lock(rfb, rec):
    holder = subprocess.Popen(["flock", ENV.lock, "sleep", "30"])
    try:
        for _ in range(100):
            if lock_held(ENV.lock):
                break
            time.sleep(0.03)
        expect(lock_held(ENV.lock), "the child did not take the keymap lock")
        rfb.tap(XK["hebrew_shin"], 0x1E)
        got = rec.presses()
    finally:
        holder.kill()
        holder.wait()
    expect(len(got) == 1 and got[0][0] != 38 and got[0][1:] == (0, 0, XK["hebrew_shin"]),
           f"shin while the bot types gave {fmt(got)}")
    expect(not rec.filled(38), f"KeyA filled: {ENV.key_line(38)}")


def case_interleaved_bot_no_group2(rfb, rec):
    # without the grab, another client saw group 2 once in 75125 reads with 50 presses each
    taps = 400
    errors = []

    def bot():
        for _ in range(taps):
            try:
                ENV.xdotool("key", "slash")
            except Exception as e:  # noqa: BLE001
                errors.append(repr(e))

    # a program reading the group as fast as it can (xdotool reads it before each key): the
    # group-2 lock, press and lock back are one step for every other client, so it never sees 2
    seen = {"reads": 0, "group2": 0}
    done = threading.Event()

    def watcher():
        dpy = X.XOpenDisplay(DISPLAY.encode())
        st = XkbStateRec()
        while not done.is_set():
            X.XkbGetState(dpy, XkbUseCoreKbd, ctypes.byref(st))
            seen["reads"] += 1
            if st.group or st.locked_group:
                seen["group2"] += 1
        X.XCloseDisplay(dpy)

    threads = [threading.Thread(target=bot), threading.Thread(target=watcher)]
    for thread in threads:
        thread.start()
    for _ in range(taps):
        rfb.tap(XK["hebrew_shin"], 0x1E)
        time.sleep(0.005)
    threads[0].join()
    done.set()
    threads[1].join()
    got = rec.presses(2.0)
    expect(not errors, f"xdotool: {errors[:3]}")
    expect(seen["reads"] > 100 and not seen["group2"], f"another client saw group 2 in {seen['group2']} of {seen['reads']} reads")
    slashes = [p for p in got if p[0] == 61 or p[3] == XK["slash"]]
    shins = [p for p in got if p not in slashes]
    expect(len(slashes) == taps and all(p == (61, 0, 0, XK["slash"]) for p in slashes),
           f"{len(slashes)} slashes, wrong: {fmt([p for p in slashes if p != (61, 0, 0, XK['slash'])][:5])}")
    expect(len(shins) == taps and all(p == (38, 1, 0, XK["hebrew_shin"]) for p in shins),
           f"{len(shins)} shins, wrong: {fmt([p for p in shins if p != (38, 1, 0, XK['hebrew_shin'])][:5])}")
    expect(rec.group() == 0, f"group {rec.group() + 1} at the end")


def case_release_after_refill(rfb, rec):
    rfb.qemu(XK["hebrew_shin"], 0x1E, True)
    held = rec.presses()
    other = Rfb(ENV.sock)
    try:
        other.confirmed(1.0)
        other.tap(XK["Cyrillic_ef"], 0x1E)
        refill = rec.presses()
    finally:
        other.close()
    rfb.qemu(XK["hebrew_shin"], 0x1E, False)
    rec.presses()
    releases = [r for r in rec.releases() if r[0] == 38]
    expect(held == [(38, 1, 0, XK["hebrew_shin"])], f"shin gave {fmt(held)}")
    fills = ENV.log_lines("physkeys: XkbChangeMap keycode 38")
    expect(len(fills) == 2 and "0x6c6" in fills[-1], f"fills {fills}, other client's presses {fmt(refill)}")
    ups = ENV.log_lines("physkeys: keycode 38 group")
    expect(ups and ups[-1].endswith("physkeys: keycode 38 group 2 up"),
           f"the held key's release was not keycode 38 in group 2: {ups[-3:]}")
    expect(all(r[1] == 1 for r in releases), f"releases {fmt(releases)}")
    expect(not rec.keys_down(), f"keys still down: {rec.keys_down()}")
    expect(rec.group() == 0, f"group {rec.group() + 1} at the end")


def case_two_clients_keep_their_own_presses(rfb, rec):
    rfb.qemu(XK["hebrew_shin"], 0x1E, True)
    held = rec.presses()
    other = Rfb(ENV.sock)
    try:
        other.confirmed(1.0)
        other.tap(XK["Cyrillic_ef"], 0x1F)
        theirs = rec.presses()
    finally:
        other.close()
    time.sleep(0.5)
    rec.presses()
    down = rec.keys_down()
    group = rec.group()
    rfb.qemu(XK["hebrew_shin"], 0x1E, False)
    rec.presses()
    releases = [r for r in rec.releases() if r[0] == 38]
    expect(held == [(38, 1, 0, XK["hebrew_shin"])], f"A's shin gave {fmt(held)}")
    expect(theirs == [(39, 1, 0, XK["Cyrillic_ef"])], f"B's ef on KeyS gave {fmt(theirs)}")
    expect(38 in down, f"after B left, keys down {down}")
    expect(group == 0, f"group {group + 1} after B left")
    expect(releases and releases[-1][:2] == (38, 1), f"A's release {fmt(releases)}")
    expect(not rec.keys_down(), f"keys still down: {rec.keys_down()}")
    expect(rec.group() == 0, f"group {rec.group() + 1} at the end")


def case_auto_repeat_fills_once(rfb, rec):
    for _ in range(5):
        rfb.qemu(XK["hebrew_shin"], 0x1E, True)
        time.sleep(0.05)
    got = rec.presses()
    rfb.qemu(XK["hebrew_shin"], 0x1E, False)
    rec.presses()
    fills = ENV.log_lines("physkeys: XkbChangeMap")
    expect(len(fills) == 1, f"{len(fills)} fills: {fills}")
    expect(got and all(p == (38, 1, 0, XK["hebrew_shin"]) for p in got), f"presses {fmt(got)}")
    expect(not rec.keys_down(), f"keys still down: {rec.keys_down()}")
    expect(rec.group() == 0, f"group {rec.group() + 1} after the release")


def case_layout_switch_mid_typing(rfb, rec):
    rfb.tap(XK["a"], 0x1E)
    rfb.tap(XK["hebrew_shin"], 0x1E)
    rfb.tap(XK["a"], 0x1E)
    got = rec.presses()
    want = [(38, 0, 0, XK["a"]), (38, 1, 0, XK["hebrew_shin"]), (38, 0, 0, XK["a"])]
    expect(got == want, f"a, shin, a gave {fmt(got)}")


def case_numpad_follows_numlock(rfb, rec):
    rfb.tap(XK["Num_Lock"])
    rec.presses()
    expect(rec.state().locked_mods & Mod2Mask, "NumLock did not lock")
    rfb.tap(XK["KP_1"], 0x4F)
    on = typed(rec.presses())
    rfb.tap(XK["Num_Lock"])
    rec.presses()
    expect(not rec.state().locked_mods & Mod2Mask, "NumLock did not unlock")
    rfb.tap(XK["KP_End"], 0x4F)
    off = typed(rec.presses())
    expect(on == [(87, 0, Mod2Mask, XK["KP_1"])], f"KP_1 with NumLock gave {fmt(on)}")
    expect(off == [(87, 0, 0, XK["KP_End"])], f"KP_End without NumLock gave {fmt(off)}")
    expect(not rec.filled(87), f"KP_1 filled: {ENV.key_line(87)}")
    expect_group1_path([(0x4F, XK["KP_1"], 87), (0x4F, XK["KP_End"], 87)])


def case_mapping_notify_arrives(rfb, rec):
    rec.presses()
    rec.mapping_notify = 0
    shin_on_key_a(rfb, rec)
    rec.presses(1.0)
    expect(rec.mapping_notify > 0, "no MappingNotify after the fill")


CASES = {
    "off": ["off_never_confirms"],
    "chords": [
        "chords_confirms",
        "hebrew_ctrl_c",
        "hebrew_ctrl_q_w",
        "azerty_ctrl_a",
        "azerty_ctrl_1",
        "german_ctrl_minus_plus",
        "capslock_ctrl_c",
        "hebrew_ctrl_shift_z",
        "altgr_merged_is_typing",
        "altgr_with_ctrl_is_typing",
        "modifiers_by_keysym",
        "unsafe_key_keysym_path",
        "unsafe_changed_key_keysym_path",
        "chords_leaves_typing",
        "release_same_path",
        "repeat_into_chord_keeps_path",
        "stale_ctrl_not_trusted",
        "multiptr_not_confirmed",
    ],
}
CASES["always"] = [c for c in CASES["chords"] if c != "chords_leaves_typing"] + [
    "hebrew_shin_group2",
    "us_typing_group1",
    "russian_case_exact",
    "dead_key_dropped",
    "space_digits_fkeys_arrows",
    "phone_letter_after_fill",
    "shared_punct_not_filled",
    "bot_after_hebrew",
    "bot_types_filled_letter_on_its_own_key",
    "foreign_second_group_kept",
    "case_partner_on_layout_by_keysym",
    "no_keyboard_input_no_fill",
    "fill_waits_for_bot_lock",
    "interleaved_bot_no_group2",
    "release_after_refill",
    "two_clients_keep_their_own_presses",
    "auto_repeat_fills_once",
    "layout_switch_mid_typing",
    "numpad_follows_numlock",
    "mapping_notify_arrives",
]
# extra x11vnc arguments: -debug_keyboard for the cases that read its log
CASE_ARGS = {
    "release_after_refill": ["-debug_keyboard"],
    "auto_repeat_fills_once": ["-debug_keyboard"],
    "us_typing_group1": ["-debug_keyboard"],
    "space_digits_fkeys_arrows": ["-debug_keyboard"],
    "numpad_follows_numlock": ["-debug_keyboard"],
    "no_keyboard_input_no_fill": ["-input", "M"],
    "multiptr_not_confirmed": ["-multiptr"],
}


def run_case(name, mode, workdir):
    global ENV
    ENV = Env(mode, workdir)
    rfb = rec = None
    try:
        ENV.start(args=CASE_ARGS.get(name, ()))
        rec = Recorder()
        rfb = Rfb(ENV.sock)
        if name not in ("off_never_confirms", "chords_confirms"):
            rfb.confirmed(1.0)
        globals()["case_" + name](rfb, rec)
        return None
    except Fail as e:
        return str(e)
    except Exception as e:  # noqa: BLE001
        return f"{type(e).__name__}: {e} ({traceback.format_exc(limit=2).strip().splitlines()[-1]}); log: {ENV.log_tail(6)}"
    finally:
        if rfb:
            rfb.close()
        if rec:
            rec.close()
        ENV.stop()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--mode", required=True, choices=["off", "chords", "always"])
    parser.add_argument("--case", action="append", default=[])
    args = parser.parse_args()
    names = args.case or CASES[args.mode]
    failed = 0
    for name in names:
        if "case_" + name not in globals():
            print(f"not ok {name}: no such case")
            failed += 1
            continue
        workdir = tempfile.mkdtemp(prefix="keys-")
        detail = run_case(name, args.mode, workdir)
        if detail is None:
            print(f"ok {name}", flush=True)
        else:
            failed += 1
            print(f"not ok {name}: {detail}", flush=True)
        shutil.rmtree(workdir, ignore_errors=True)
    print(f"# {len(names) - failed}/{len(names)} passed (mode {args.mode})")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
