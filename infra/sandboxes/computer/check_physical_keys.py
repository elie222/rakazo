#!/usr/bin/env python3
"""Check x11vnc's physical keys (noVNC's QEMU extended key event) on a real display.

Run inside a container that has the patched x11vnc, Xvfb, xmodmap, xdotool and python3:

    python3 check_physical_keys.py --mode off|chords|always [--case NAME ...]

Each case gets a fresh Xvfb and x11vnc, started the way the control x11vnc is
(-xkb -forever -shared -nopw -rfbport 0 -unixsock, X11VNC_KEYMAP_SETTLE_MS=20,
an xmodmap -pke snapshot, a group-2 record and a keymap lock). A small RFB 3.8 client sends plain and QEMU key
events over the unix socket, and a small X client records each KeyPress:
(keycode, group, modifiers, keysym in that group); both are in physical_keys_rig.py beside
this file. Prints "ok <name>" or "not ok <name>: <detail>" and exits non-zero on any failure.
"""

import argparse
import ctypes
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

from physical_keys_rig import (
    DISPLAY,
    XK,
    ControlMask,
    Env,
    Fail,
    LockMask,
    Mod2Mask,
    Recorder,
    Rfb,
    ShiftMask,
    X,
    XkbStateRec,
    XkbUseCoreKbd,
    expect,
    fmt,
    is_modifier_keysym,
    release_command,
    typed,
    valgrind_errors,
    wait_until,
)


ENV = None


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


def case_fill_waits_for_bot_lock(rfb, rec):
    holder = ENV.hold_lock()
    try:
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


# ---------------------------------------------------------------- cleanup


def filled_now(rec, keycode):
    rec.presses(0)
    return rec.filled(keycode)


def expect_cleaned(rec, keycodes, label):
    """x11vnc's fills on keycodes are gone, its record is empty, nothing is down and the group is 1."""
    wait_until(lambda: not any(filled_now(rec, kc) for kc in keycodes) and not rec.keys_down())
    left = [ENV.key_line(kc) for kc in keycodes if filled_now(rec, kc)]
    expect(not left, f"{label}: still filled: {left}; log: {ENV.log_tail(6)}")
    expect(not ENV.record_lines(), f"{label}: the record still has {ENV.record_lines()}")
    expect(not rec.keys_down(), f"{label}: keys still down: {rec.keys_down()}")
    expect(rec.group() == 0, f"{label}: group {rec.group() + 1}")


def case_last_client_leaves(rfb, rec):
    shin_on_key_a(rfb, rec)
    expect(ENV.record_lines() == [(38, XK["hebrew_shin"])], f"record after the fill: {ENV.record_lines()}")
    ENV.lock_group2(rec)  # x11vnc must lock group 1 itself: removing group 2 does not
    rfb.close()
    expect_cleaned(rec, [38], "after the last client left")


def case_killed_client_mid_press(rfb, rec):
    rfb.qemu(XK["hebrew_shin"], 0x1E, True)
    rfb.qemu(XK["ISO_Level3_Shift"], 0xB8, True)
    held = rec.presses()
    lvl3 = rec.keycode_of(XK["ISO_Level3_Shift"])
    down = rec.keys_down()
    expect(lvl3 in down and len(down) == 2, f"held {fmt(held)}, keys down {down}")
    rfb.sock.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0))  # a reset, as a killed tab
    rfb.close()
    wait_until(lambda: not rec.keys_down())
    expect(not rec.keys_down(), f"keys still down after the client went: {rec.keys_down()}; log: {ENV.log_tail(6)}")
    expect(rec.group() == 0, f"group {rec.group() + 1} after the client went")


def case_sigterm_cleans(rfb, rec):
    shin_on_key_a(rfb, rec)
    rfb.qemu(XK["hebrew_shin"], 0x1E, True)  # and held when x11vnc is stopped
    held = rec.presses()
    expect(held == [(38, 1, 0, XK["hebrew_shin"])] and 38 in rec.keys_down(),
           f"held shin gave {fmt(held)}, keys down {rec.keys_down()}")
    ENV.x11vnc.send_signal(signal.SIGTERM)
    ENV.x11vnc.wait(10)
    expect_cleaned(rec, [38], "after SIGTERM")


def case_sigterm_locks_group1(rfb, rec):
    # nothing held: releasing a held key would lock group 1 by itself
    shin_on_key_a(rfb, rec)
    ENV.lock_group2(rec)
    ENV.x11vnc.send_signal(signal.SIGTERM)
    ENV.x11vnc.wait(10)
    expect_cleaned(rec, [38], "after SIGTERM")


def case_sigkill_then_start_cleans(rfb, rec):
    shin_on_key_a(rfb, rec)
    expect(ENV.record_lines() == [(38, XK["hebrew_shin"])], f"record after the fill: {ENV.record_lines()}")
    ENV.x11vnc.send_signal(signal.SIGKILL)
    ENV.x11vnc.wait(10)
    expect(filled_now(rec, 38), f"KeyA not filled after SIGKILL: {ENV.key_line(38)}")
    ENV.lock_group2(rec)  # as an x11vnc killed inside its grab leaves it
    ENV.start_x11vnc()
    expect_cleaned(rec, [38], "after a new x11vnc started")


def case_crash_mid_refill_cleans(rfb, rec):
    shin_on_key_a(rfb, rec)
    rfb.tap(XK["hebrew_qoph"], 0x1E)
    got = rec.presses()
    expect(got == [(38, 1, 0, XK["hebrew_qoph"])], f"qof on KeyA gave {fmt(got)}")
    # the refill keeps the keysym it replaces in the record
    want = [(38, XK["hebrew_qoph"], XK["hebrew_shin"])]
    expect(ENV.record_lines() == want, f"record after the refill: {ENV.record_lines()}, not {want}")
    ENV.x11vnc.send_signal(signal.SIGKILL)
    ENV.x11vnc.wait(10)
    # as if killed during a refill of qof to resh, after the record and before the keymap changed
    with open(ENV.record, "w") as f:
        f.write(f"38 {XK['hebrew_resh']:#x} {XK['hebrew_qoph']:#x}\n")
    rec.presses(0)
    expect(rec.level1(38, 1) == XK["hebrew_qoph"], f"KeyA's group 2 is {rec.level1(38, 1):#x} after SIGKILL")
    ENV.start_x11vnc()
    expect_cleaned(rec, [38], "after a new x11vnc started")


def case_cleanup_waits_for_bot_lock(rfb, rec):
    shin_on_key_a(rfb, rec)
    ENV.lock_group2(rec)
    holder = ENV.hold_lock()
    try:
        rfb.close()
        wait_until(lambda: ENV.log_lines("keymap lock busy"))
        expect(ENV.log_lines("keymap lock busy"), f"no cleanup while the bot types; log: {ENV.log_tail(6)}")
        time.sleep(0.3)
        # the bot's xdotool locks the group of each key it sends: x11vnc leaves the group to it
        expect(rec.group() == 1, f"group {rec.group() + 1} changed while the bot held the keymap lock")
        expect(filled_now(rec, 38), f"KeyA's fill removed while the bot held the keymap lock: {ENV.key_line(38)}")
        expect(ENV.record_lines() == [(38, XK["hebrew_shin"])], f"record while the bot typed: {ENV.record_lines()}")
    finally:
        holder.kill()
        holder.wait()
    # the next cleanup removes it
    again = Rfb(ENV.sock)
    again.confirmed(1.0)
    again.close()
    expect_cleaned(rec, [38], "after the next client left")


def case_later_layout_second_group_kept(rfb, rec):
    shin_on_key_a(rfb, rec)
    # the computer switches to a layout with a second group of its own, ש on KeyA as well
    subprocess.run(["setxkbmap", "-display", DISPLAY, "us,il"], check=True)
    rec.presses()
    expect(rec.level1(38, 1) == XK["hebrew_shin"], f"KeyA's group 2 is {rec.level1(38, 1):#x} after setxkbmap us,il")
    before = subprocess.run(["xkbcomp", "-xkb", DISPLAY, "-"], capture_output=True, text=True, check=True).stdout
    rfb.close()
    wait_until(lambda: not ENV.record_lines())
    time.sleep(0.5)
    expect(not ENV.record_lines(), f"the record still has {ENV.record_lines()}")
    after = subprocess.run(["xkbcomp", "-xkb", DISPLAY, "-"], capture_output=True, text=True, check=True).stdout
    rec.presses(0)
    expect(rec.level1(38, 1) == XK["hebrew_shin"],
           f"KeyA's group 2 is {rec.level1(38, 1):#x} after the client left: {ENV.key_line(38)}")
    expect(after == before, "the layout's keymap changed after the client left")


def case_refused_confirm_dropped(rfb, rec):
    # x11vnc under valgrind: a client whose confirmation cannot be written leaves no record behind
    expect(shutil.which("valgrind"), "no valgrind")
    vglog = os.path.join(ENV.dir, "valgrind.log")
    rfb.close()
    ENV.x11vnc.send_signal(signal.SIGTERM)
    ENV.x11vnc.wait(10)
    ENV.wrap = ["valgrind", "--error-limit=no", f"--log-file={vglog}"]
    ENV.start_x11vnc(wait=120.0)
    first = Rfb(ENV.sock)
    expect(first.confirmed(30.0), f"the first client was not confirmed; log: {ENV.log_tail(6)}")
    refused = Rfb(ENV.sock, encodings=(0,))
    time.sleep(1.0)
    # x11vnc stopped, so it reads the request only after the client has gone and its write fails
    ENV.x11vnc.send_signal(signal.SIGSTOP)
    try:
        refused.sock.sendall(struct.pack(">BxHi", 2, 1, -258))
        refused.close()
    finally:
        ENV.x11vnc.send_signal(signal.SIGCONT)
    wait_until(lambda: ENV.log_lines("physkeys: write"), 30.0)
    expect(ENV.log_lines("physkeys: write"), f"the confirmation did not fail; log: {ENV.log_tail(6)}")
    first.close()  # the last client: the cleanup goes over the clients x11vnc knows
    time.sleep(3.0)
    ENV.x11vnc.send_signal(signal.SIGTERM)  # and once more on exit
    try:
        ENV.x11vnc.wait(60)
    except subprocess.TimeoutExpired:
        ENV.x11vnc.kill()
        ENV.x11vnc.wait()
    errors = valgrind_errors(vglog)
    expect(not errors, f"{len(errors)} invalid accesses: {errors[:2]}")


def case_foreign_two_groups_untouched(rfb, rec):
    # the display's layout has two groups of its own (us,il), set before x11vnc started
    before = subprocess.run(["xkbcomp", "-xkb", DISPLAY, "-"], capture_output=True, text=True, check=True).stdout
    query = subprocess.run(["setxkbmap", "-display", DISPLAY, "-query"], capture_output=True, text=True).stdout
    expect(rec.level1(38, 1) == XK["hebrew_shin"],
           f"KeyA's group 2 is {rec.level1(38, 1):#x}, not ש: {ENV.key_line(38)}; {' '.join(query.split())}; "
           f"setxkbmap said: {ENV.before_err!r}")
    rfb.close()
    time.sleep(1.5)
    after = subprocess.run(["xkbcomp", "-xkb", DISPLAY, "-"], capture_output=True, text=True, check=True).stdout
    expect(rec.level1(38, 1) == XK["hebrew_shin"], f"KeyA's group 2 is {rec.level1(38, 1):#x} after the client left")
    expect(after == before, "the keymap changed after the client left")
    expect(rec.group() == 0, f"group {rec.group() + 1} after the client left")


def case_record_respects_change(rfb, rec):
    shin_on_key_a(rfb, rec)
    rfb.tap(XK["Cyrillic_ef"], 0x1F)
    got = rec.presses()
    expect(got == [(39, 1, 0, XK["Cyrillic_ef"])], f"ef on KeyS gave {fmt(got)}")
    # someone else gives KeyA's group 2 an 'x' of their own
    ENV.xmodmap("-e", "keycode 38 = a A x X")
    rec.presses()
    expect(rec.level1(38, 1) == XK["x"], f"KeyA's group 2 is {rec.level1(38, 1):#x} after xmodmap")
    rfb.close()
    expect_cleaned(rec, [39], "after the last client left")
    expect(rec.level1(38, 1) == XK["x"], f"KeyA's group 2 is {rec.level1(38, 1):#x}, not the 'x' set: {ENV.key_line(38)}")


def case_release_hook_releases_altgr(rfb, rec):
    ENV.xdotool("keydown", "ISO_Level3_Shift")
    rec.presses()
    lvl3 = rec.keycode_of(XK["ISO_Level3_Shift"])
    expect(lvl3 in rec.keys_down(), f"ISO_Level3_Shift ({lvl3}) is not down: {rec.keys_down()}")
    command = release_command(DISPLAY, os.path.dirname(os.path.abspath(__file__)))
    subprocess.run(["sh", "-c", command], check=True)
    rec.presses()
    expect(lvl3 not in rec.keys_down(), f"ISO_Level3_Shift still down after '{command}'")


CASES = {
    "off": ["off_never_confirms", "foreign_two_groups_untouched", "release_hook_releases_altgr"],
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
        "killed_client_mid_press",
        "refused_confirm_dropped",
        "foreign_two_groups_untouched",
        "release_hook_releases_altgr",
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
    "last_client_leaves",
    "sigterm_cleans",
    "sigterm_locks_group1",
    "sigkill_then_start_cleans",
    "crash_mid_refill_cleans",
    "record_respects_change",
    "cleanup_waits_for_bot_lock",
    "later_layout_second_group_kept",
]
# commands run on the new display before its snapshot and x11vnc: the display's own layout
CASE_BEFORE = {
    "foreign_two_groups_untouched": [["setxkbmap", "-display", DISPLAY, "us,il"]],
}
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
        ENV.start(args=CASE_ARGS.get(name, ()), before=CASE_BEFORE.get(name, ()))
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
