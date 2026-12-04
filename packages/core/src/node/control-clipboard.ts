/**
 * Runs beside the control x11vnc, on one display, and only carries clipboard text: it never grabs
 * or holds a key, and the person's keys reach the computer exactly as pressed. Each program pastes
 * its own clipboard, which this keeps up to date.
 *
 * Client → computer: x11vnc runs with '-nosetclipboard -nosetprimary' while this runs, so a client's
 * text only lands in CUT_BUFFER0, and x11vnc never claims a selection this would have to race. The
 * embed starts its text with a mark, and only marked text is a client's: xterm writes its own
 * selections to CUT_BUFFER0 too, and x11vnc can leave old text there, and an unmarked buffer is
 * left alone, whatever it holds. Marked text, without its mark, always becomes the CLIPBOARD and
 * the PRIMARY selection, each served as UTF-8 by a new xclip, whoever owned them before, a browser
 * that copied something included. A new owner for every paste also keeps Chromium, which caches by
 * owner, from pasting older text. The VNC clipboard carries one byte per character, so the embed
 * sends UTF-8 bytes through it. The buffer is emptied once read, so a mark is never there for a
 * terminal to paste.
 *
 * Text a phone's keyboard produced has no paste key behind it, so the embed marks it to be pasted
 * as well. Once the new owners serve it, this presses Shift+Insert, which pastes in xterm and the
 * browsers alike, and nothing else: the one key it ever sends, and only for that mark. Pressed
 * here, it can never reach the computer before the text it pastes, however the network delays the
 * text. The same text pasted again keeps its CLIPBOARD owner, and PRIMARY gets a new one first
 * when a selection took it since.
 *
 * x11vnc names its desktop for the marks where this runs, which is how the embed knows to send
 * them.
 *
 * This also carries real copies to the client, because x11vnc alone cannot: it sends the old
 * clipboard on connect, sends plain text selections, and asks applications for Latin-1, which
 * turns Hebrew and emoji into question marks. x11vnc then also runs with its selection watching off
 * ('-noprimary -noclipboard'), and each new CLIPBOARD owner's UTF-8 text is written to CUT_BUFFER0,
 * which x11vnc still forwards. A mark at its start tells the embed it is a real copy. The buffer is
 * emptied right after, so the mark is never there for a terminal to paste.
 *
 * The owner is recognized by its window, never by its process still running: an owner that just
 * lost the selection to an application can take a moment to exit, and the application's copy must
 * not be replaced in that moment.
 *
 * The owners die with this process, so pasted text does not outlive the control lease.
 */
export const CLIPBOARD_WATCHER_PROGRAM = `import ctypes as C, ctypes.util, os, re, signal, subprocess, sys, time

display, x11vnc_log = sys.argv[1:3]
x = C.CDLL(ctypes.util.find_library("X11"))
libc = C.CDLL(None)
x.XOpenDisplay.restype = C.c_void_p
x.XOpenDisplay.argtypes = [C.c_char_p]
x.XDefaultRootWindow.restype = C.c_ulong
x.XDefaultRootWindow.argtypes = [C.c_void_p]
x.XInternAtom.restype = C.c_ulong
x.XInternAtom.argtypes = [C.c_void_p, C.c_char_p, C.c_int]
x.XSelectInput.argtypes = [C.c_void_p, C.c_ulong, C.c_long]
x.XNextEvent.argtypes = [C.c_void_p, C.c_void_p]
x.XGetSelectionOwner.restype = C.c_ulong
x.XGetSelectionOwner.argtypes = [C.c_void_p, C.c_ulong]
x.XFree.argtypes = [C.c_void_p]
x.XGetWindowProperty.argtypes = [
    C.c_void_p, C.c_ulong, C.c_ulong, C.c_long, C.c_long, C.c_int, C.c_ulong,
    C.POINTER(C.c_ulong), C.POINTER(C.c_int), C.POINTER(C.c_ulong), C.POINTER(C.c_ulong),
    C.POINTER(C.c_void_p),
]
x.XSync.argtypes = [C.c_void_p, C.c_int]
x.XStoreBytes.argtypes = [C.c_void_p, C.c_char_p, C.c_int]
x.XDeleteProperty.argtypes = [C.c_void_p, C.c_ulong, C.c_ulong]
PROPERTY_CHANGE_MASK = 1 << 22
SET_SELECTION_OWNER_MASK = 1
# Whole-number words of XFixesSelectionNotifyEvent on a 64-bit X client.
FIXES_OWNER_WORD = 6
FIXES_SELECTION_WORD = 7
# x11vnc will not forward a clipboard larger than this.
MAX_PUBLISHED_BYTES = 256 * 1024
# clipboard-bridge.js uses the same marks: one on every real copy sent to it, and one on each text
# it sends, to be taken, or to be taken and then pasted.
COPY_MARK = bytes([2]) + b"rakazo-copy" + bytes([3])
PASTE_MARK = bytes([2]) + b"rakazo-paste" + bytes([3])
PASTE_NOW_MARK = bytes([2]) + b"rakazo-paste-now" + bytes([3])
# x11vnc reads a changed buffer within this time.
COPY_FORWARD_SECONDS = 0.3
PROPERTY_NOTIFY = 28
PROPERTY_NEW_VALUE = 0
PR_SET_PDEATHSIG = 1
# A new xclip owns CLIPBOARD within milliseconds. Its window is then known to be this owner's, so
# its own clipboard change is never published back as a copy.
OWNER_WAIT_SECONDS = 1
# Whole-number words of XPropertyEvent on a 64-bit X client.
ATOM_WORD = 5
STATE_INT = 14

# An X error, such as a window that went away while being read, must not end the watcher.
ignore_x_error = C.CFUNCTYPE(C.c_int, C.c_void_p, C.c_void_p)(lambda _display, _error: 0)
x.XSetErrorHandler(ignore_x_error)

connection = x.XOpenDisplay(display.encode())
if not connection:
    sys.exit(1)
root = x.XDefaultRootWindow(connection)
cut_buffer = x.XInternAtom(connection, b"CUT_BUFFER0", 0)
clipboard = x.XInternAtom(connection, b"CLIPBOARD", 0)
primary = x.XInternAtom(connection, b"PRIMARY", 0)
x.XSelectInput(connection, root, PROPERTY_CHANGE_MASK)
fixes_event = None
if ctypes.util.find_library("Xfixes"):
    xfixes = C.CDLL(ctypes.util.find_library("Xfixes"))
    xfixes.XFixesQueryExtension.argtypes = [C.c_void_p, C.POINTER(C.c_int), C.POINTER(C.c_int)]
    xfixes.XFixesSelectSelectionInput.argtypes = [C.c_void_p, C.c_ulong, C.c_ulong, C.c_ulong]
    event_base, error_base = C.c_int(), C.c_int()
    if xfixes.XFixesQueryExtension(connection, C.byref(event_base), C.byref(error_base)):
        xfixes.XFixesSelectSelectionInput(connection, root, clipboard, SET_SELECTION_OWNER_MASK)
        fixes_event = event_base.value
x.XSync(connection, 0)
holder = None
held = None
holder_window = 0
primary_holder = None
primary_window = 0


def buffer_bytes():
    kind, unit, count, rest, data = C.c_ulong(), C.c_int(), C.c_ulong(), C.c_ulong(), C.c_void_p()
    failed = x.XGetWindowProperty(connection, root, cut_buffer, 0, 1 << 24, 0, 0, C.byref(kind),
                                  C.byref(unit), C.byref(count), C.byref(rest), C.byref(data))
    if failed:
        return b""
    value = C.string_at(data, count.value) if data.value and unit.value == 8 else b""
    if data.value:
        x.XFree(data)
    return value


def x11vnc_window():
    try:
        with open(x11vnc_log, errors="replace") as log:
            found = re.search(r"created selwin: (0x[0-9a-f]+)", log.read())
    except OSError:
        return None
    return int(found.group(1), 16) if found else None


def clipboard_bytes():
    try:
        return subprocess.run(["xclip", "-display", display, "-o", "-selection", "clipboard"],
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=1).stdout
    except (OSError, subprocess.TimeoutExpired):
        return None


def holds_clipboard(owner):
    # While its process runs its window cannot be reused, so an equal id is really this owner.
    return owner == holder_window and holder is not None and holder.poll() is None


def holds_primary():
    # As for CLIPBOARD, by its window: any selection made since takes PRIMARY from it.
    owner = x.XGetSelectionOwner(connection, primary)
    return (owner != 0 and owner == primary_window and primary_holder is not None
            and primary_holder.poll() is None)


def client_text(raw):
    try:
        raw.decode("utf-8")
        return raw
    except UnicodeDecodeError:
        return raw.decode("latin-1").encode("utf-8")


def serve(selection, text):
    owner = subprocess.Popen(
        ["xclip", "-display", display, "-selection", selection, "-i", "-quiet"],
        stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        preexec_fn=lambda: libc.prctl(PR_SET_PDEATHSIG, signal.SIGTERM))
    owner.stdin.write(text)
    owner.stdin.close()
    return owner


def claim_primary(text):
    # A plain xterm pastes PRIMARY with Shift+Insert, and x11vnc no longer sets it.
    global primary_holder, primary_window
    primary_window = 0
    if primary_holder is not None:
        primary_holder.kill()
        primary_holder.wait()
        primary_holder = None
    try:
        primary_holder = serve("primary", text)
    except OSError:
        pass


def owner_text():
    for target, encoding in (("UTF8_STRING", "utf-8"), ("STRING", "latin-1")):
        try:
            result = subprocess.run(
                ["xclip", "-display", display, "-o", "-selection", "clipboard", "-t", target],
                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=1)
        except (OSError, subprocess.TimeoutExpired):
            return None
        if result.returncode == 0 and result.stdout:
            limited = result.stdout[:MAX_PUBLISHED_BYTES - len(COPY_MARK)]
            return limited.decode(encoding, "ignore").encode("utf-8")
    return None


def publish_copy(owner):
    if owner == 0 or holds_clipboard(owner) or owner == x11vnc_window():
        return
    text = owner_text()
    if not text:
        return
    marked = COPY_MARK + text
    x.XStoreBytes(connection, marked, len(marked))
    x.XSync(connection, 0)
    # Stopped during the wait, the mark still must not stay behind.
    signal.signal(signal.SIGTERM, stop_publishing)
    try:
        time.sleep(COPY_FORWARD_SECONDS)
    finally:
        signal.signal(signal.SIGTERM, signal.SIG_DFL)
    # A client's text that arrived meanwhile stays for the event loop to handle.
    if buffer_bytes() == marked:
        x.XDeleteProperty(connection, root, cut_buffer)
        x.XSync(connection, 0)


def clear_mark():
    if buffer_bytes().startswith(COPY_MARK):
        x.XDeleteProperty(connection, root, cut_buffer)
        x.XSync(connection, 0)


def stop_publishing(_signal, _frame):
    clear_mark()
    sys.exit(0)


def new_owner(selection, previous, deadline):
    while time.monotonic() < deadline:
        current = x.XGetSelectionOwner(connection, selection)
        if current and current != previous:
            return current
        time.sleep(0.002)
    return 0


def take(text, previous_owner, for_paste):
    # True once this owner serves the text as CLIPBOARD, and for a paste also once PRIMARY has a
    # new owner, so the paste key that follows pastes this text and no older one.
    global holder, held, holder_window, primary_window
    holder_window = 0
    try:
        owner = serve("clipboard", text)
    except OSError:
        return False
    holder, held = owner, text
    previous_primary = x.XGetSelectionOwner(connection, primary)
    claim_primary(text)
    deadline = time.monotonic() + OWNER_WAIT_SECONDS
    current = new_owner(clipboard, previous_owner, deadline)
    if not current:
        # It never took the clipboard, and must not claim it over a later copy.
        owner.kill()
        owner.wait()
        return False
    # Another application can claim the selection first. A read that times out is a very large
    # text still arriving, which only this owner can be serving.
    served = clipboard_bytes()
    if served is not None and served != text:
        return False
    holder_window = current
    if for_paste:
        primary_window = new_owner(primary, previous_primary, deadline)
    return True


def reclaim_primary(text):
    # A selection made since the text was taken owns PRIMARY, and Shift+Insert would paste it.
    global primary_window
    previous_primary = x.XGetSelectionOwner(connection, primary)
    claim_primary(text)
    primary_window = new_owner(primary, previous_primary, time.monotonic() + OWNER_WAIT_SECONDS)


def press_paste():
    # Shift+Insert alone, pressed and let go: no other key is pressed or let go.
    try:
        subprocess.run(["xdotool", "key", "shift+Insert"], env=dict(os.environ, DISPLAY=display),
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=2)
    except (OSError, subprocess.TimeoutExpired):
        pass


def empty_buffer(raw):
    # Once read, a mark must not stay behind for a terminal to paste.
    if buffer_bytes() == raw:
        x.XDeleteProperty(connection, root, cut_buffer)
        x.XSync(connection, 0)


def on_buffer_change():
    raw = buffer_bytes()
    if raw.startswith(PASTE_NOW_MARK):
        body, pastes = raw[len(PASTE_NOW_MARK):], True
    elif raw.startswith(PASTE_MARK):
        body, pastes = raw[len(PASTE_MARK):], False
    else:
        # A terminal's own selection, text x11vnc kept from before, or this watcher's own copy:
        # never a client's, whatever it holds.
        return
    empty_buffer(raw)
    if not body:
        return
    text = client_text(body)
    owner = x.XGetSelectionOwner(connection, clipboard)
    if holds_clipboard(owner) and text == held:
        taken = True
        if pastes and not holds_primary():
            reclaim_primary(text)
    else:
        # Whoever held the clipboard, a client's text now replaces it.
        taken = take(text, owner, pastes)
    if taken and pastes:
        press_paste()


# A watcher stopped in the middle of a copy could have left one.
clear_mark()
event = C.create_string_buffer(192)
while True:
    x.XNextEvent(connection, event)
    words = C.cast(event, C.POINTER(C.c_long))
    ints = C.cast(event, C.POINTER(C.c_int))
    if fixes_event is not None and ints[0] == fixes_event:
        if words[FIXES_SELECTION_WORD] == clipboard:
            try:
                publish_copy(words[FIXES_OWNER_WORD])
            except OSError:
                pass
    elif ints[0] == PROPERTY_NOTIFY and words[ATOM_WORD] == cut_buffer and ints[STATE_INT] == PROPERTY_NEW_VALUE:
        try:
            on_buffer_change()
        except OSError:
            pass
`;
