#!/usr/bin/env python3
"""Check x11vnc's physical keys (noVNC's QEMU extended key event) on a real display.

Run inside a container that has the patched x11vnc, Xvfb, xmodmap, xdotool and python3:

    python3 check_physical_keys.py --mode off|chords|always [--case NAME ...]

Each case gets a fresh Xvfb and x11vnc, started the way the control x11vnc is
(-xkb -forever -shared -nopw -rfbport 0 -unixsock, X11VNC_KEYMAP_SETTLE_MS=20
and an xmodmap -pke snapshot). A small RFB 3.8 client sends plain and QEMU key
events over the unix socket, and a small X client records each KeyPress:
(keycode, group, modifiers, keysym in that group). Prints "ok <name>" or
"not ok <name>: <detail>" and exits non-zero on any failure.
"""

import argparse
import ctypes
import ctypes.util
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
    "Shift_L": 0xFFE1,
    "Shift_R": 0xFFE2,
    "Control_L": 0xFFE3,
    "Caps_Lock": 0xFFE5,
    "ISO_Level3_Shift": 0xFE03,
}
ShiftMask, LockMask, ControlMask = 1, 2, 4
Mod1Mask, Mod4Mask, Mod5Mask = 8, 64, 128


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

    def lookup(self, keycode, state):
        """The keysym of keycode with state (modifiers and group bits) in the recorder's map."""
        mods_rtrn = ctypes.c_uint()
        ks = ctypes.c_ulong()
        X.XkbTranslateKeyCode(self.xkb, keycode, state, ctypes.byref(mods_rtrn), ctypes.byref(ks))
        return ks.value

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
        self.xvfb = None
        self.x11vnc = None

    def start(self, extra_env=None):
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
        env.update(extra_env or {})
        with open(self.log, "a") as log:
            self.x11vnc = subprocess.Popen(
                ["x11vnc", "-display", DISPLAY, "-xkb", "-forever", "-shared", "-nopw", "-rfbport", "0",
                 "-unixsock", self.sock, "-ncache", "0", "-wait", "5", "-defer", "5"],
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
    expect(len(got) == 1 and got[0][0] != 54 and got[0][2] & ControlMask == 0 and got[0][3] == XK["hebrew_bet"],
           f"bet after a stale Ctrl gave {fmt(got)}")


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
    ],
}
CASES["always"] = [c for c in CASES["chords"] if c != "chords_leaves_typing"]


def run_case(name, mode, workdir):
    global ENV
    ENV = Env(mode, workdir)
    rfb = rec = None
    try:
        ENV.start()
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
