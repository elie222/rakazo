/**
 * Clipboard bridge for the chrome-less noVNC embed. It carries clipboard text and never catches,
 * holds, delays, drops or replaces a key: Ctrl+V, Shift+Insert, Cmd+V and every other key reach
 * noVNC as pressed, on a phone as with a keyboard and mouse, and the computer's programs paste
 * their own clipboard, which this keeps up to date.
 *
 * Host → computer: Debian noVNC 1.3 only syncs the clipboard from the full vnc.html panel. The app
 * around this frame reads the host clipboard when the person comes back to the screen and posts it
 * here, and a phone reads its own clipboard here; text the computer does not hold yet goes over.
 * Text a phone's keyboard produced has no paste key behind it, so the computer pastes it itself
 * once it holds it.
 * Computer → host: noVNC reports a copy on the computer as a "clipboard" event, and nothing writes
 * it to the host clipboard without a listener. A computer that reads marks marks its real copies;
 * any other, such as a stock one in noVNC's own viewer, sends each copy as plain text.
 */

const NOTICE_MS = 4000;

export const PASTE_REFUSED = "This text can't be pasted here";

/**
 * The computer's clipboard watcher starts every real copy with this. x11vnc also forwards old
 * text when it starts and a terminal's plain selections, and those must not reach the host.
 */
export const REMOTE_COPY_MARK = "\u0002rakazo-copy\u0003";

/**
 * Starts the host's text for the computer's clipboard watcher, which takes only marked text: a
 * terminal's own selections land where x11vnc puts a client's text, and are told apart by this.
 * The computer looks for this name in the image before it runs that watcher.
 */
export const REMOTE_PASTE_MARK = "\u0002rakazo-paste\u0003";

/**
 * Starts text the computer pastes itself once it holds it, with Shift+Insert, which pastes in
 * xterm and the browsers alike. Only text a phone's keyboard produced is sent this way: it has no
 * paste key to pass. Nothing here sends that key, so it can never reach the computer before the
 * text it pastes.
 */
export const REMOTE_PASTE_NOW_MARK = "\u0002rakazo-paste-now\u0003";

/**
 * The desktop name the computer's x11vnc reports where its clipboard watcher reads the marks
 * above. Without it, as on a computer set up before the marks, text goes over unmarked, as such a
 * computer reads it, and a phone's keyboard types its text instead.
 */
export const REMOTE_CLIPBOARD_DESKTOP = "rakazo-marked-clipboard";

// The VNC server closes a client that sends more than 1 MB of clipboard text.
const MAX_CLIPBOARD_BYTES = 900_000;

const LINE_BREAK = /\r\n|\r|\n/g;

/** noVNC's clipboard keeps only the low byte of each character. */
function isLatin1Text(text) {
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) > 0xff) return false;
  }
  return true;
}

/** Typed input that holds a line break and something more. A lone line break is just Enter. */
export function isMultiLineText(text) {
  if (!text) return false;
  const lines = text.split(LINE_BREAK);
  return lines.length > 2 || (lines.length === 2 && lines.join("") !== "");
}

/** True when noVNC RFB can accept clipboard and key events. */
export function isRfbConnected(rfb) {
  const state = rfb?._rfbConnectionState;
  return !state || state === "connected";
}

// What this phone's clipboard last held, as far as this page knows.
const phoneText = new WeakMap();
// What the computer's clipboard holds, as far as this page knows: its last real copy, or the last
// text sent to it. Forgotten on every new connection, which may not reach the same clipboard.
const computerText = new WeakMap();
// A computer copy the phone could not take because it was in another app.
const pendingCopies = new WeakMap();
// A computer copy the PC clipboard refused because the screen did not have focus. It goes to the
// PC once the app's next read shows the PC copied no text since, and gives way to any it did.
const refusedCopies = new WeakMap();
// What the PC clipboard holds, as far as this page knows: the app's last offer, or a computer copy
// written to it since.
const hostText = new WeakMap();
// The phone clipboard the computer held before a phone keyboard's text replaced it there, to go
// back on the next read, so the computer's paste keys paste the phone's clipboard again.
const replacedPhoneText = new WeakMap();
const syncedConnections = new WeakSet();
// The order of this page's writes to the host clipboard: how many were begun, and the newest that
// went through.
const hostWrites = new WeakMap();
// Whether the current connection's computer reads marked text. Every connection names its
// desktop before it connects, so this always describes the current one.
const readsMarks = new WeakMap();
const nameListeners = new WeakSet();

/** Learns, for every connection, whether the computer reads marked text. */
function listenForDesktopName(rfb) {
  if (nameListeners.has(rfb) || typeof rfb?.addEventListener !== "function") return;
  nameListeners.add(rfb);
  rfb.addEventListener("desktopname", (event) => {
    readsMarks.set(rfb, event?.detail?.name === REMOTE_CLIPBOARD_DESKTOP);
  });
}

/** The text's UTF-8 bytes, one character each, the only form the VNC clipboard can carry. */
function utf8BytesAsText(text) {
  const bytes = new TextEncoder().encode(text);
  let out = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    out += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return out;
}

function fitsClipboard(text) {
  return new TextEncoder().encode(text).length <= MAX_CLIPBOARD_BYTES;
}

/**
 * Gives the computer the text as its clipboard, marked where the computer reads marks, and
 * remembers that it holds it.
 */
function sendToComputer(rfb, text, mark = REMOTE_PASTE_MARK) {
  const wire = utf8BytesAsText(text);
  rfb.clipboardPasteFrom(readsMarks.get(rfb) === true ? `${mark}${wire}` : wire);
  const held = computerText.get(rfb);
  if (mark !== REMOTE_PASTE_NOW_MARK) replacedPhoneText.delete(rfb);
  else if (phoneText.has(rfb) && held === phoneText.get(rfb) && held !== text) {
    replacedPhoneText.set(rfb, held);
  }
  computerText.set(rfb, text);
}

/** Forgets what the computer holds whenever a new connection starts. */
function forgetOnConnect(rfb) {
  if (typeof rfb?.addEventListener !== "function") return () => {};
  const forget = () => {
    computerText.delete(rfb);
    replacedPhoneText.delete(rfb);
  };
  rfb.addEventListener("connect", forget);
  return () => rfb.removeEventListener?.("connect", forget);
}

/** The text of a marked copy from the computer, or null for anything else x11vnc forwarded. */
function copiedText(wire) {
  if (!wire.startsWith(REMOTE_COPY_MARK)) return null;
  const body = wire.slice(REMOTE_COPY_MARK.length);
  if (!body || !isLatin1Text(body)) return null;
  const bytes = Uint8Array.from(body, (character) => character.charCodeAt(0));
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
}

/**
 * The text of a copy made on the computer, or null for anything else x11vnc forwarded. Only a
 * computer that reads marks marks its copies, and from it unmarked text is never a copy. Any other
 * computer sends every copy as plain text.
 */
function computerCopy(rfb, wire) {
  if (readsMarks.get(rfb) === true || wire.startsWith(REMOTE_COPY_MARK)) return copiedText(wire);
  return wire || null;
}

/**
 * Tells the app around this frame that the computer's clipboard changed: with
 * { rakazoClipboardCopied: true } once the host clipboard holds the copy, so the app compares its
 * next read with that, and with { rakazoClipboardChanged: true } when the host clipboard refused
 * it, so the app offers its clipboard once more and this page learns whether the PC copied
 * anything since.
 */
function tellParent(windowTarget, message) {
  const parent = windowTarget?.parent;
  if (!parent || parent === windowTarget) return;
  try {
    parent.postMessage(message, "*");
  } catch {
    // A parent that went away has no clipboard to keep track of.
  }
}

/**
 * Writes the text to the host clipboard. Writes can finish out of order, and the clipboard then
 * holds the newer text, so this resolves true only for a write newer than every one that already
 * went through. Only such a write may change what this page believes the host clipboard holds.
 * @param {object} rfb
 * @param {{ writeText: (text: string) => Promise<void> }} clipboard
 * @param {string} text
 * @returns {Promise<boolean>}
 */
function writeHostClipboard(rfb, clipboard, text) {
  let order = hostWrites.get(rfb);
  if (!order) {
    order = { begun: 0, through: 0 };
    hostWrites.set(rfb, order);
  }
  order.begun += 1;
  const mine = order.begun;
  return Promise.resolve(clipboard.writeText(text)).then(() => {
    if (mine < order.through) return false;
    order.through = mine;
    return true;
  });
}

/**
 * Text a phone's keyboard produced (typed lines, a clipboard strip's paste, a suggestion,
 * dictation) and the native app's paste command. The text goes to the computer marked to be
 * pasted, and the computer presses the paste key itself once the text is its clipboard: nothing
 * here sends a key. Line breaks go in as they are: the app pasted into decides what they do.
 * `before` runs only when the text is really going in, right before it, so a refusal leaves the
 * computer untouched. Text too large for the clipboard is refused with a notice. A computer that
 * reads no marks gets nothing, and the keyboard types the text instead.
 * @param {{ viewOnly?: boolean, clipboardPasteFrom?: (text: string) => void, addEventListener?: Function, _rfbConnectionState?: string }} rfb
 * @param {{ notice?: any }} [options]
 * @returns {(text: string, options?: { before?: () => void }) => boolean}
 */
export function createPasteFlow(rfb, { notice = null } = {}) {
  let noticeTimer = null;
  listenForDesktopName(rfb);

  const tell = (message) => {
    if (!notice) return;
    notice.textContent = message;
    notice.hidden = false;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => {
      notice.hidden = true;
    }, NOTICE_MS);
  };
  return (text, { before } = {}) => {
    if (!text || rfb.viewOnly || !isRfbConnected(rfb)) return false;
    if (typeof rfb.clipboardPasteFrom !== "function") return false;
    if (!fitsClipboard(text)) {
      tell(PASTE_REFUSED);
      return true;
    }
    if (readsMarks.get(rfb) !== true) return false;
    before?.();
    sendToComputer(rfb, text, REMOTE_PASTE_NOW_MARK);
    return true;
  };
}

/**
 * Sandbox → host copy: Debian noVNC 1.3 dispatches a "clipboard" CustomEvent
 * with detail.text when x11vnc reports a remote CLIPBOARD change
 * (ServerCutText). navigator.clipboard.writeText needs a secure context and
 * can be denied without a gesture. The copy is what the computer holds from then on, so the host's
 * next offer of the same text is not sent back to it. The app around this frame is told either way:
 * a refused copy waits for a phone's return where the phone sync runs, and otherwise for the app's
 * answer to its next read, which says whether the PC copied any newer text.
 * @param {{ addEventListener?: (type: string, listener: (event: object) => void) => void, removeEventListener?: (type: string, listener: (event: object) => void) => void } | null | undefined} rfb
 * @param {{ accepts?: () => boolean, clipboard?: { writeText?: (text: string) => Promise<void> } | null, windowTarget?: any }} [options]
 * @returns {() => void} detach
 */
export function attachRemoteClipboardCopy(rfb, options = {}) {
  const clipboard = options.clipboard ?? globalThis.navigator?.clipboard;
  const windowTarget = options.windowTarget ?? globalThis;
  if (typeof rfb?.addEventListener !== "function") return () => {};
  if (!clipboard || typeof clipboard.writeText !== "function") return () => {};
  listenForDesktopName(rfb);
  // The newest copy made on the computer. An older copy whose write ends later changes nothing.
  let latestCopy = 0;
  const onClipboard = async (event) => {
    const wire = event?.detail?.text;
    // Only while this viewer may write the clipboard, as when it controls the computer.
    if (typeof wire !== "string" || options.accepts?.() === false) return;
    const copy = computerCopy(rfb, wire);
    if (copy === null) return;
    latestCopy += 1;
    const mine = latestCopy;
    computerText.set(rfb, copy);
    pendingCopies.delete(rfb);
    refusedCopies.delete(rfb);
    replacedPhoneText.delete(rfb);
    let newest;
    try {
      newest = await writeHostClipboard(rfb, clipboard, copy);
    } catch {
      // A newer copy is on its way, and its own write decides what waits and what the app hears.
      if (mine !== latestCopy) return;
      // Refused while the person is in another app. The sync delivers it when they return.
      if (syncedConnections.has(rfb)) {
        pendingCopies.set(rfb, copy);
      } else {
        refusedCopies.set(rfb, copy);
        tellParent(windowTarget, { rakazoClipboardChanged: true });
      }
      return;
    }
    // A newer write already went through, so the clipboard holds that text, and the app heard of it.
    // An older copy that went through after a newer one was refused is recorded, since the clipboard
    // does hold it, and the refused copy still waits.
    if (!newest) return;
    phoneText.set(rfb, copy);
    hostText.set(rfb, copy);
    tellParent(windowTarget, { rakazoClipboardCopied: true });
  };
  rfb.addEventListener("clipboard", onClipboard);
  const stopForgetting = forgetOnConnect(rfb);
  return () => {
    rfb.removeEventListener?.("clipboard", onClipboard);
    stopForgetting();
  };
}

/**
 * Phone → computer copy. A browser cannot watch the clipboard, so it is read when control starts,
 * when the person comes back to this page, and on their next touch. The first read only records
 * what was already there, so taking control never sends an old clipboard to the computer. Nothing
 * is pasted, only made available: a hardware keyboard's paste keys reach the computer as pressed
 * and paste it there.
 * @param {{ viewOnly?: boolean, clipboardPasteFrom?: (text: string) => void, addEventListener?: Function, removeEventListener?: Function, _rfbConnectionState?: string }} rfb
 * @param {{ clipboard?: { readText?: () => Promise<string>, writeText?: (text: string) => Promise<void> } | null, documentTarget?: any, windowTarget?: any }} [options]
 * @returns {() => void} detach
 */
export function attachHostClipboardSync(rfb, options = {}) {
  const clipboard = options.clipboard ?? globalThis.navigator?.clipboard;
  const page = options.documentTarget ?? globalThis.document;
  const windowTarget = options.windowTarget ?? page?.defaultView ?? globalThis;
  if (rfb?.viewOnly || !page || typeof clipboard?.readText !== "function") return () => {};
  if (typeof rfb.clipboardPasteFrom !== "function") return () => {};
  listenForDesktopName(rfb);
  let needsRead = true;
  let reading = false;
  let detached = false;
  // Moves on whenever the person leaves, so a read begun before that is not trusted after it.
  let visit = 0;
  // They left before the phone clipboard could be read, so what they bring back is new.
  let leftBeforeFirstRead = false;
  syncedConnections.add(rfb);

  function settle(text) {
    if (!phoneText.has(rfb) && !leftBeforeFirstRead) {
      phoneText.set(rfb, text);
      return;
    }
    leftBeforeFirstRead = false;
    if (!phoneText.has(rfb) || text !== phoneText.get(rfb)) {
      // The phone copied something newer than a computer copy still waiting for it.
      pendingCopies.delete(rfb);
      phoneText.set(rfb, text);
      if (text && fitsClipboard(text)) sendToComputer(rfb, text);
      return;
    }
    const waiting = pendingCopies.get(rfb);
    if (waiting === undefined) {
      if (text && replacedPhoneText.get(rfb) === text && fitsClipboard(text)) {
        sendToComputer(rfb, text);
      }
      return;
    }
    pendingCopies.delete(rfb);
    if (typeof clipboard.writeText !== "function") return;
    writeHostClipboard(rfb, clipboard, waiting)
      .then((newest) => {
        if (!newest) return;
        phoneText.set(rfb, waiting);
        tellParent(windowTarget, { rakazoClipboardCopied: true });
      })
      .catch(() => undefined);
  }

  async function read(gesture) {
    if (detached || !needsRead || reading) return;
    if (page.visibilityState === "hidden" || !isRfbConnected(rfb)) return;
    reading = true;
    const started = visit;
    // A frame only gets focus from a tap the page handled itself, and reading requires focus.
    if (page.hasFocus?.() === false) windowTarget.focus?.();
    const focused = page.hasFocus?.() !== false;
    let text;
    try {
      text = await clipboard.readText();
    } catch {
      reading = false;
      // Some browsers read only during a tap, so only a refused tap waits for the next return.
      if (gesture && focused && started === visit) needsRead = false;
      return;
    }
    reading = false;
    if (detached) return;
    if (started !== visit) {
      read(false);
      return;
    }
    needsRead = false;
    if (isRfbConnected(rfb)) settle(text);
    else needsRead = true;
  }

  const left = () => {
    visit += 1;
    needsRead = true;
    if (!phoneText.has(rfb)) leftBeforeFirstRead = true;
  };
  const onVisibility = () => {
    if (page.visibilityState === "hidden") left();
    else read(false);
  };
  const onConnect = () => read(false);
  const onFocus = () => read(false);
  const onTap = () => read(true);

  page.addEventListener("visibilitychange", onVisibility);
  page.addEventListener("pointerup", onTap, true);
  windowTarget.addEventListener?.("blur", left);
  windowTarget.addEventListener?.("focus", onFocus);
  rfb.addEventListener?.("connect", onConnect);
  return () => {
    detached = true;
    syncedConnections.delete(rfb);
    page.removeEventListener("visibilitychange", onVisibility);
    page.removeEventListener("pointerup", onTap, true);
    windowTarget.removeEventListener?.("blur", left);
    windowTarget.removeEventListener?.("focus", onFocus);
    rfb.removeEventListener?.("connect", onConnect);
  };
}

/**
 * Host → computer from the app around this frame. The app reads the host clipboard when the
 * person comes back to the screen and posts it here as { rakazoClipboard: text }; only the parent
 * page is heard, and only its messages: no key is listened to. Text the computer does not hold yet
 * becomes its clipboard, and nothing is pressed: the person's own paste key pastes it. Text that
 * arrives before the screen connects goes over once it does, unless a copy on the computer came
 * first. Text too large for the VNC clipboard is refused with a notice. When this window gets
 * focus the parent is asked to read its clipboard again ({ rakazoClipboardCheck: true }), since a
 * parent hears nothing when the person comes back to a screen that kept the focus.
 * A computer copy the PC clipboard refused stays the computer's clipboard while the app offers
 * only the PC text it offered before: that text is older, and the copy goes to the PC instead. A
 * different offer is something the PC copied since, and goes over the computer copy. When the app
 * finds no text on the PC clipboard ({ rakazoClipboardEmpty: true }) or cannot read it
 * ({ rakazoClipboardUnread: true }), nothing newer can go to the computer, so the copy goes to the
 * PC as well. These answers are never answered with another request to read.
 * @param {{ viewOnly?: boolean, clipboardPasteFrom?: (text: string) => void, _rfbConnectionState?: string, addEventListener?: Function, removeEventListener?: Function }} rfb
 * @param {{ clipboard?: { writeText?: (text: string) => Promise<void> } | null, windowTarget?: any, notice?: { hidden: boolean, textContent: string | null } | null }} [options]
 * @returns {() => void} detach
 */
export function attachParentClipboard(rfb, options = {}) {
  const windowTarget = options.windowTarget ?? globalThis;
  const notice = options.notice ?? null;
  const clipboard = options.clipboard ?? globalThis.navigator?.clipboard;
  const parent = windowTarget?.parent;
  if (rfb?.viewOnly || typeof rfb?.clipboardPasteFrom !== "function") return () => {};
  if (!parent || parent === windowTarget || typeof windowTarget.addEventListener !== "function") {
    return () => {};
  }
  listenForDesktopName(rfb);
  // Offered before the screen connected, and still to go over.
  let waiting = null;
  // Too large, and already said so.
  let refused = null;
  let noticeTimer = null;

  const tell = (message) => {
    if (!notice) return;
    notice.textContent = message;
    notice.hidden = false;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => {
      notice.hidden = true;
    }, NOTICE_MS);
  };
  // Writes a refused computer copy to the PC clipboard, which takes it once this window has focus.
  const handOver = (copy) => {
    if (typeof clipboard?.writeText !== "function") return;
    writeHostClipboard(rfb, clipboard, copy)
      .then((newest) => {
        if (refusedCopies.get(rfb) === copy) refusedCopies.delete(rfb);
        if (!newest) return;
        hostText.set(rfb, copy);
        tellParent(windowTarget, { rakazoClipboardCopied: true });
      })
      .catch(() => undefined);
  };
  const offer = (text) => {
    if (rfb.viewOnly) return;
    if (!isRfbConnected(rfb)) {
      waiting = text;
      return;
    }
    waiting = null;
    const unchanged = hostText.has(rfb) && hostText.get(rfb) === text;
    hostText.set(rfb, text);
    const refusedCopy = refusedCopies.get(rfb);
    if (refusedCopy !== undefined && unchanged) {
      handOver(refusedCopy);
      return;
    }
    refusedCopies.delete(rfb);
    if (computerText.has(rfb) && computerText.get(rfb) === text) return;
    if (!fitsClipboard(text)) {
      if (refused !== text) tell(PASTE_REFUSED);
      refused = text;
      return;
    }
    sendToComputer(rfb, text);
  };
  // The app found no text on the PC clipboard to offer, or could not read it.
  const noTextOffered = (empty) => {
    if (rfb.viewOnly) return;
    if (empty) hostText.set(rfb, "");
    const refusedCopy = refusedCopies.get(rfb);
    if (refusedCopy !== undefined) handOver(refusedCopy);
  };
  const onMessage = (event) => {
    if (event?.source !== parent) return;
    const data = event.data;
    const text = data?.rakazoClipboard;
    if (typeof text === "string" && text) offer(text);
    else if (data?.rakazoClipboardEmpty === true) noTextOffered(true);
    else if (data?.rakazoClipboardUnread === true) noTextOffered(false);
  };
  const onConnect = () => {
    computerText.delete(rfb);
    if (waiting !== null) offer(waiting);
  };
  // A copy made on the computer is newer than anything offered before it.
  const onCopy = (event) => {
    const wire = event?.detail?.text;
    if (typeof wire === "string" && computerCopy(rfb, wire) !== null) waiting = null;
  };
  const onFocus = () => {
    try {
      // The app offers only text that differs from its last read, and a refused copy needs that
      // read offered again to tell whether the PC copied anything since.
      if (refusedCopies.has(rfb)) parent.postMessage({ rakazoClipboardChanged: true }, "*");
      parent.postMessage({ rakazoClipboardCheck: true }, "*");
    } catch {
      // A parent that went away has no clipboard to give.
    }
  };

  windowTarget.addEventListener("message", onMessage);
  windowTarget.addEventListener("focus", onFocus);
  rfb.addEventListener?.("connect", onConnect);
  rfb.addEventListener?.("clipboard", onCopy);
  return () => {
    clearTimeout(noticeTimer);
    windowTarget.removeEventListener?.("message", onMessage);
    windowTarget.removeEventListener?.("focus", onFocus);
    rfb.removeEventListener?.("connect", onConnect);
    rfb.removeEventListener?.("clipboard", onCopy);
  };
}
