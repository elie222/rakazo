#!/usr/bin/env python3
"""The rig check_physical_keys.py runs its cases on: a small X client that records each key
event, a small RFB 3.8 client that sends plain and QEMU key events over x11vnc's -unixsock, and
the Xvfb and x11vnc a case runs against."""

import ctypes
import ctypes.util
import fcntl
import os
import re
import signal
import socket
import struct
import subprocess
import threading
import time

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
    "hebrew_qoph": 0xCF7,
    "hebrew_resh": 0xCF8,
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
X.XkbLockGroup.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_uint]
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
        # shutdown first: a close alone leaves the socket open while the reader thread is in recv()
        try:
            self.sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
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
        self.record = os.path.join(workdir, f"keymap-group2-{DISPLAY_NUMBER}")
        self.before_err = ""
        self.args = []
        self.xvfb = None
        self.x11vnc = None
        self.keeper = None
        self.wrap = []  # a command x11vnc runs under (valgrind)

    def start(self, extra_env=None, args=(), before=()):
        """Xvfb, then each command of before (the display's own layout), the snapshot and x11vnc."""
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
        # Xvfb resets its keymap when its last client leaves: hold a connection, as the desktop does
        self.keeper = X.XOpenDisplay(DISPLAY.encode())
        for command in before:
            done = subprocess.run(command, capture_output=True, text=True)
            self.before_err += done.stderr.strip()[:300]
            if done.returncode:
                raise RuntimeError(f"{' '.join(command)}: exit {done.returncode}, {done.stderr.strip()[:300]}")
        with open(self.snapshot, "w") as snap:
            subprocess.run(["xmodmap", "-display", DISPLAY, "-pke"], stdout=snap, check=True)
        self.start_x11vnc(extra_env)

    def start_x11vnc(self, extra_env=None, wait=10.0):
        env = dict(os.environ)
        env["X11VNC_PHYSICAL_KEYS"] = self.mode
        env["X11VNC_PHYSICAL_KEYS_SNAPSHOT"] = self.snapshot
        env["X11VNC_KEYMAP_SETTLE_MS"] = "20"
        env["X11VNC_KEYMAP_LOCK"] = self.lock
        env["X11VNC_PHYSICAL_KEYS_RECORD"] = self.record
        env.update(extra_env or {})
        if os.path.exists(self.sock):
            os.unlink(self.sock)  # left by an x11vnc that was killed
        with open(self.log, "a") as log:
            self.x11vnc = subprocess.Popen(
                [*self.wrap, "x11vnc", "-display", DISPLAY, "-xkb", "-forever", "-shared", "-nopw", "-rfbport", "0",
                 "-unixsock", self.sock, "-ncache", "0", "-wait", "5", "-defer", "5", *self.args],
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=log,
                stderr=subprocess.STDOUT,
            )
        for _ in range(int(wait / 0.05)):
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

    def record_lines(self):
        """The lines of x11vnc's group-2 record, [] when it is empty or missing: (keycode, keysym),
        and (keycode, keysym, replaced keysym) for a key being refilled."""
        try:
            with open(self.record) as f:
                text = f.read()
        except FileNotFoundError:
            return []
        lines = (line.split() for line in text.splitlines() if line.strip())
        return [(int(f[0]), *(int(x, 16) for x in f[1:])) for f in lines]

    def hold_lock(self):
        """A child that holds the keymap lock, as the bot's typing does; killing it frees the lock
        (-o: its sleep does not inherit the lock)."""
        holder = subprocess.Popen(["flock", "-o", self.lock, "sleep", "30"])
        wait_until(lambda: lock_held(self.lock), 3.0)
        expect(lock_held(self.lock), "the child did not take the keymap lock")
        return holder

    def lock_group2(self, rec):
        """Lock group 2 from another X client, as a crash inside x11vnc's grab would leave it."""
        X.XkbLockGroup(self.keeper, XkbUseCoreKbd, 1)
        X.XSync(self.keeper, 0)
        wait_until(lambda: rec.group() == 1, 2.0)
        expect(rec.group() == 1, f"group {rec.group() + 1} after locking group 2 ({self.key_line(38)})")

    def key_line(self, keycode):
        out = subprocess.run(["xmodmap", "-display", DISPLAY, "-pke"], capture_output=True, text=True).stdout
        return next((line.strip() for line in out.splitlines() if line.split()[1:2] == [str(keycode)]), "")

    def xmodmap(self, *args):
        subprocess.run(["xmodmap", "-display", DISPLAY, *args], check=True)

    def xdotool(self, *args):
        subprocess.run(["xdotool", *args], check=True, env=dict(os.environ, DISPLAY=DISPLAY))

    def stop(self):
        if self.keeper:
            X.XCloseDisplay(self.keeper)
            self.keeper = None
        for proc in (self.x11vnc, self.xvfb):
            if proc and proc.poll() is None:
                proc.send_signal(signal.SIGTERM)
                try:
                    proc.wait(5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()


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


def wait_until(cond, timeout=5.0):
    end = time.time() + timeout
    while time.time() < end:
        if cond():
            return True
        time.sleep(0.05)
    return cond()


def lock_held(path):
    with open(path, "a") as f:
        try:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return True
        fcntl.flock(f, fcntl.LOCK_UN)
        return False


def valgrind_errors(path):
    """The Invalid read, write and free reports in a valgrind log, each as one string."""
    with open(path, errors="replace") as f:
        lines = f.read().splitlines()
    blocks, block = [], None
    for line in lines:
        body = line.split("== ", 1)[1] if line.startswith("==") and "== " in line else None
        if body is None:
            continue
        if body.startswith("Invalid "):
            block = [body]
            blocks.append(block)
        elif block is not None and body.strip():
            block.append(body.strip())
        else:
            block = None
    return [" | ".join(b[:8]) for b in blocks]


def release_command(display, here):
    """The command control-input-release.ts's releaseHeldInputCommand(display) gives."""
    paths = [
        os.path.join(here, "control-input-release.ts"),
        os.path.join(here, "..", "..", "..", "packages", "core", "src", "node", "control-input-release.ts"),
    ]
    path = next((p for p in paths if os.path.exists(p)), None)
    expect(path, f"no control-input-release.ts in {paths}")
    with open(path) as f:
        source = f.read()
    held = re.search(r"const HELD_INPUT = \[(.*?)\]\.join\(\" \"\)", source, re.S)
    template = re.search(r"export function releaseHeldInputCommand\(display: string\) \{\s*return `([^`]*)`;", source)
    expect(held and template, "control-input-release.ts has no HELD_INPUT or releaseHeldInputCommand")
    words = re.findall(r'^\s*"([^"]*)",?\s*$', held.group(1), re.M)
    return template.group(1).replace("${display}", display).replace("${HELD_INPUT}", " ".join(words))
