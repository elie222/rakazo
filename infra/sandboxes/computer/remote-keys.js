// The remote keyboard's named keys and its modifiers, which one tap holds and the next lets go.
// A held modifier is not down on the remote while it waits: it goes down and up around each key,
// click, scroll step or drag it applies to, so a lost connection cannot leave it stuck.

const REPEAT_DELAY_MS = 400;
const REPEAT_INTERVAL_MS = 60;
// Repeats sent since the computer last answered. A stalled link can hold no more than this.
const REPEAT_MAX_UNANSWERED = 3;

const functionKeys = Object.fromEntries(
  Array.from({ length: 12 }, (_, index) => [
    `F${index + 1}`,
    { keysym: 0xffbe + index, code: `F${index + 1}` },
  ]),
);

export const REMOTE_KEYS = Object.freeze({
  Control: { keysym: 0xffe3, code: "ControlLeft" },
  Alt: { keysym: 0xffe9, code: "AltLeft" },
  Shift: { keysym: 0xffe1, code: "ShiftLeft" },
  Super: { keysym: 0xffeb, code: "MetaLeft" },
  Escape: { keysym: 0xff1b, code: "Escape" },
  Tab: { keysym: 0xff09, code: "Tab" },
  Return: { keysym: 0xff0d, code: "Enter" },
  Backspace: { keysym: 0xff08, code: "Backspace" },
  Delete: { keysym: 0xffff, code: "Delete" },
  Insert: { keysym: 0xff63, code: "Insert" },
  Home: { keysym: 0xff50, code: "Home" },
  End: { keysym: 0xff57, code: "End" },
  PageUp: { keysym: 0xff55, code: "PageUp" },
  PageDown: { keysym: 0xff56, code: "PageDown" },
  ArrowLeft: { keysym: 0xff51, code: "ArrowLeft" },
  ArrowUp: { keysym: 0xff52, code: "ArrowUp" },
  ArrowRight: { keysym: 0xff53, code: "ArrowRight" },
  ArrowDown: { keysym: 0xff54, code: "ArrowDown" },
  ...functionKeys,
  PrintScreen: { keysym: 0xff61, code: "PrintScreen" },
  ContextMenu: { keysym: 0xff67, code: "ContextMenu" },
});

/** In the order they go down. They come up in reverse. */
export const REMOTE_MODIFIERS = Object.freeze(["Control", "Alt", "Shift", "Super"]);

/**
 * Shortcuts the PC's browser or system keeps for itself, so a key pressed on the PC never reaches
 * the computer: Chrome takes Ctrl+W, T, N, Shift+T and Tab in a normal tab, and Windows takes
 * Alt+Tab, Alt+F4, Alt+Space and the Windows key. One tap sends the whole shortcut, with the
 * person's held modifiers added. Alt+Tab is one whole press: the computer's window manager goes
 * through the windows in a fixed order, so each tap still reaches the next window. Alt+Space opens
 * the window menu, on fluxbox as on Windows.
 *
 * `systems` names the computers a shortcut works on; without it, it works on all. Win is the right
 * Super key alone, so it never lifts a left Super that a held modifier or the person keeps down. It
 * is kept for Windows computers: Linux ones (fluxbox) react to no lone Super, so the Keys panel
 * leaves it out, and Win+key goes through the Super modifier.
 */
export const REMOTE_SHORTCUTS = Object.freeze({
  CloseTab: { modifiers: ["Control"], keysym: 0x77, code: "KeyW" },
  NewTab: { modifiers: ["Control"], keysym: 0x74, code: "KeyT" },
  NewWindow: { modifiers: ["Control"], keysym: 0x6e, code: "KeyN" },
  ReopenTab: { modifiers: ["Control", "Shift"], keysym: 0x74, code: "KeyT" },
  NextTab: { modifiers: ["Control"], ...REMOTE_KEYS.Tab },
  SwitchWindow: { modifiers: ["Alt"], ...REMOTE_KEYS.Tab },
  CloseWindow: { modifiers: ["Alt"], ...REMOTE_KEYS.F4 },
  WindowMenu: { modifiers: ["Alt"], keysym: 0x20, code: "Space" },
  Win: {
    modifiers: [],
    keysym: 0xffec,
    code: "MetaRight",
    ignores: ["Super"],
    systems: ["windows"],
  },
});

/** The shortcuts that work on a computer of this system, in the panel's order. */
export function shortcutsFor(system) {
  return Object.keys(REMOTE_SHORTCUTS).filter(
    (name) => REMOTE_SHORTCUTS[name].systems?.includes(system) ?? true,
  );
}

const REPEATING_KEYS = new Set([
  "ArrowLeft",
  "ArrowUp",
  "ArrowRight",
  "ArrowDown",
  "Backspace",
  "Delete",
]);

const ISO_LEFT_TAB = 0xfe20;
// Shift_L and Shift_R.
const SHIFT_KEYSYMS = [0xffe1, 0xffe2];
const UNICODE_KEYSYM_BASE = 0x1000000;
// The image's keymap is a US one. Shift turns each of these keys into the one at its place below.
const US_KEYS = "1234567890-=[]\\;',./`";
const US_SHIFTED_KEYS = '!@#$%^&*()_+{}|:"<>?~';

/** X autorepeat is off for the person typing, so these keys repeat with timed taps. */
export function isRepeatingKey(name) {
  return REPEATING_KEYS.has(name);
}

// Shift, Control, Alt, Meta, Super and Hyper, on either side.
const isModifierKeysym = (keysym) => keysym >= 0xffe1 && keysym <= 0xffee;

/**
 * True while a hardware key is down on noVNC's own keyboard, the one on its canvas. That keyboard
 * sends its keys straight to the computer, so a key it holds is the person's, and lifting it there
 * would cut a key they are still pressing. noVNC exposes this on no public API.
 */
export function heldOnCanvas(rfb, keysym) {
  const list = rfb._keyboard?._keyDownList;
  return Boolean(list) && Object.values(list).includes(keysym);
}

// The character of each old X keysym, read back once from noVNC's lookup. Those characters all sit
// below U+10000, and keysyms from 0xfd00 on are keys, not characters.
const oldKeysymCharacters = new WeakMap();

function oldKeysymCharacter(keysym, lookup) {
  let characters = oldKeysymCharacters.get(lookup);
  if (!characters) {
    characters = new Map();
    for (let codePoint = 0x100; codePoint < 0x10000; codePoint += 1) {
      const old = lookup(codePoint);
      if (old < 0xfd00 && !characters.has(old)) characters.set(old, codePoint);
    }
    oldKeysymCharacters.set(lookup, characters);
  }
  return characters.get(keysym);
}

/**
 * x11vnc types exactly the keysym it is sent and lifts a Shift that would change it, so Shift with
 * `a` would type `a`. With Shift held, a key goes as the keysym Shift gives it on the image's
 * keymap. Keys Shift does not change, such as arrows, Home and Delete, keep theirs. noVNC gives
 * most letters beyond Latin-1, such as ł or Cyrillic, their old X keysym, which only its `lookup`
 * can read back, and the capital goes the way noVNC would send it typed.
 */
export function shiftedKeysym(keysym, lookup) {
  if (keysym === REMOTE_KEYS.Tab.keysym) return ISO_LEFT_TAB;
  // A Latin-1 keysym is its code point. Other characters are the code point plus the base, or an
  // old keysym.
  const latin1 = keysym >= 0x20 && keysym <= 0xff;
  const unicode = keysym >= UNICODE_KEYSYM_BASE + 0x100 && keysym <= UNICODE_KEYSYM_BASE + 0x10ffff;
  let original;
  if (latin1) original = keysym;
  else if (unicode) original = keysym - UNICODE_KEYSYM_BASE;
  else if (lookup) original = oldKeysymCharacter(keysym, lookup);
  if (original === undefined) return keysym;
  const character = String.fromCodePoint(original);
  const usKey = US_KEYS.indexOf(character);
  const shifted = Array.from(usKey >= 0 ? US_SHIFTED_KEYS[usKey] : character.toUpperCase());
  // ß has no single capital, and the capital of ÿ is outside Latin-1.
  if (shifted.length !== 1) return keysym;
  const codePoint = shifted[0].codePointAt(0);
  if (latin1) return codePoint <= 0xff ? codePoint : keysym;
  if (codePoint < 0x100 || codePoint === original) return keysym;
  return lookup ? lookup(codePoint) : UNICODE_KEYSYM_BASE + codePoint;
}

function plainKey(name) {
  if (!Object.hasOwn(REMOTE_KEYS, name) || REMOTE_MODIFIERS.includes(name)) return null;
  return REMOTE_KEYS[name];
}

export function createRemoteKeys(rfb, { onChange, lookupKeysym } = {}) {
  const held = new Map(REMOTE_MODIFIERS.map((name) => [name, false]));
  const listeners = new Set(onChange ? [onChange] : []);
  // Every modifier now down on the remote, from any source, as keysym to code.
  const down = new Map();
  // Modifiers the person holds on a hardware keyboard through the phone's input, whose noVNC
  // keyboard sends them to `keyEvent`. Their lift arrives there too.
  const heldByPerson = new Set();
  // Keys noVNC pressed with held modifiers, each to the keysym it went as, and the modifiers kept
  // down until the last of them lifts.
  const heldKeys = new Map();
  let heldModifiers = [];
  let repeatTimer = null;
  let stopWatchingLink = null;
  // The press behind the running repeat, and one still waiting out its start delay.
  let runningPress = null;
  let delayedPress = null;
  // Pointer gestures in progress. releaseAll empties it, which ends their hold on the modifiers.
  const openGestures = new Set();

  const notify = () => {
    for (const listener of listeners) listener();
  };

  const activeModifiers = () => REMOTE_MODIFIERS.filter((name) => held.get(name));

  /** Presses what is not already down, and returns only what it pressed. */
  function pressModifiers(names) {
    const pressed = [];
    for (const name of names) {
      const { keysym, code } = REMOTE_KEYS[name];
      if (down.has(keysym) || heldOnCanvas(rfb, keysym)) continue;
      down.set(keysym, code);
      rfb.sendKey(keysym, code, true);
      pressed.push(name);
    }
    return pressed;
  }

  // A modifier the person pressed meanwhile is theirs to lift. One pressed on the canvas lifts
  // straight on the computer, and one pressed through the phone's input stays down for `keyEvent`.
  function releaseModifiers(names) {
    for (const name of [...names].reverse()) {
      const { keysym, code } = REMOTE_KEYS[name];
      if (heldByPerson.has(keysym)) continue;
      if (down.delete(keysym) && !heldOnCanvas(rfb, keysym)) rfb.sendKey(keysym, code, false);
    }
  }

  /** `shift` sends the key as Shift gives it, for a Shift already down that is not pressed here. */
  function sendChord(names, keysym, code, shift = names.includes("Shift")) {
    if (names.length === 0 && !shift) {
      rfb.sendKey(keysym, code);
      return;
    }
    const sent = shift ? shiftedKeysym(keysym, lookupKeysym) : keysym;
    const pressed = pressModifiers(names);
    rfb.sendKey(sent, code, true);
    rfb.sendKey(sent, code, false);
    releaseModifiers(pressed);
  }

  /**
   * Sends one key with the person's held modifiers. With `latched: false` it leaves them out, for
   * keys the person did not type, such as an autocorrect's Backspaces. `control` adds Control for
   * this key either way.
   */
  function applyToTap(keysym, code, { control = false, latched = true } = {}) {
    if (keysym == null || rfb.viewOnly) return;
    const names = latched ? activeModifiers() : [];
    if (control && !names.includes("Control")) names.unshift("Control");
    sendChord(names, keysym, code);
  }

  function tap(name, { control = false } = {}) {
    if (Object.hasOwn(REMOTE_SHORTCUTS, name)) {
      tapShortcut(REMOTE_SHORTCUTS[name], control);
      return;
    }
    const key = plainKey(name);
    if (key) applyToTap(key.keysym, key.code, { control });
  }

  const alreadyDown = (keysym) => down.has(keysym) || heldOnCanvas(rfb, keysym);

  /**
   * The shortcut's own modifiers and the held ones. A Shift already down, left or right, turns Tab
   * into Shift+Tab and W into Shift+W; it stays the person's, neither pressed again nor let go. A
   * lone key such as Win sends nothing while the person holds that key, so it never lifts it.
   */
  function tapShortcut(shortcut, control) {
    if (rfb.viewOnly) return;
    if (shortcut.modifiers.length === 0 && alreadyDown(shortcut.keysym)) return;
    const wanted = (name) =>
      (shortcut.modifiers.includes(name) || held.get(name) || (control && name === "Control")) &&
      !shortcut.ignores?.includes(name);
    const names = REMOTE_MODIFIERS.filter(wanted);
    const shift = names.includes("Shift") || SHIFT_KEYSYMS.some(alreadyDown);
    sendChord(names, shortcut.keysym, shortcut.code, shift);
  }

  function endRunningRepeat() {
    clearTimeout(repeatTimer);
    repeatTimer = null;
    runningPress = null;
    stopWatchingLink?.();
    stopWatchingLink = null;
  }

  /** Ends the running repeat and any press still waiting to start, which hears `onCancel`. */
  function stopRepeat() {
    const waiting = delayedPress;
    delayedPress = null;
    clearTimeout(waiting?.timer);
    endRunningRepeat();
    waiting?.onCancel?.();
  }

  /**
   * Returns whether the link can take another repeat. The browser's send buffer alone misses a
   * short stall, because the network layer accepts a few small key events, so this also counts
   * what the computer has not answered. noVNC exposes neither on its public API.
   */
  function watchLink() {
    const socket = rfb._sock?._websocket;
    if (!socket) return () => true;
    let unanswered = 1;
    const onAnswer = () => {
      unanswered = 0;
    };
    socket.addEventListener("message", onAnswer);
    stopWatchingLink = () => socket.removeEventListener("message", onAnswer);
    return () => {
      if (socket.bufferedAmount > 0 || unanswered >= REPEAT_MAX_UNANSWERED) return false;
      unanswered += 1;
      return true;
    };
  }

  /**
   * Sends the key now and, for a repeating key, keeps sending it until `stopRepeat`. With `delay`
   * the first send waits that long and then calls `onStart`, so a swipe can still drop the press.
   * `stopRepeat` cancels a waiting press and calls its `onCancel`. Returns a function that quietly
   * ends this press alone, leaving any other press running.
   */
  function startRepeat(name, { delay = 0, onStart, onCancel } = {}) {
    const press = {};
    if (delay > 0) {
      clearTimeout(delayedPress?.timer);
      const timer = setTimeout(() => {
        delayedPress = null;
        sendRepeating(name, press);
        onStart?.();
      }, delay);
      delayedPress = { press, timer, onCancel };
    } else {
      stopRepeat();
      sendRepeating(name, press);
    }
    return () => {
      if (delayedPress?.press === press) {
        clearTimeout(delayedPress.timer);
        delayedPress = null;
      }
      if (runningPress === press) endRunningRepeat();
    };
  }

  function sendRepeating(name, press) {
    endRunningRepeat();
    const key = plainKey(name);
    if (!key || rfb.viewOnly) return;
    // The modifiers held when the press began belong to all of its repeats.
    const names = activeModifiers();
    sendChord(names, key.keysym, key.code);
    if (!isRepeatingKey(name)) return;
    runningPress = press;
    const linkReady = watchLink();
    const schedule = (delay) => {
      repeatTimer = setTimeout(() => {
        if (linkReady()) sendChord(names, key.keysym, key.code);
        schedule(REPEAT_INTERVAL_MS);
      }, delay);
    };
    schedule(REPEAT_DELAY_MS);
  }

  function toggleModifier(name) {
    if (!held.has(name) || rfb.viewOnly) return;
    held.set(name, !held.get(name));
    notify();
  }

  /** Holds `names`, plus Shift when asked, for `fn`. Anything already down stays down. */
  function runHolding(names, shift, fn) {
    const pressed = pressModifiers(
      REMOTE_MODIFIERS.filter((name) => names.includes(name) || (shift && name === "Shift")),
    );
    try {
      fn();
    } finally {
      releaseModifiers(pressed);
    }
  }

  /** Runs one complete pointer action, such as a click, with the person's modifiers held. */
  function withPointerModifiers(fn, { shift = false } = {}) {
    if (!rfb.viewOnly) runHolding(activeModifiers(), shift, fn);
  }

  /** Captures the held modifiers for one gesture, which keeps them until it closes. */
  function openGesture(onInterrupt) {
    const names = activeModifiers();
    const gesture = {
      onInterrupt,
      names: () => (openGestures.has(gesture) ? names : []),
      isOpen: () => openGestures.has(gesture),
      close() {
        openGestures.delete(gesture);
      },
    };
    openGestures.add(gesture);
    return gesture;
  }

  /**
   * Holds the person's modifiers down for a drag, from before the press until the returned
   * function runs after the release. They stay tracked, so `releaseAll` still lifts them, and it
   * calls `onInterrupt` first so the drag can drop while they are down.
   */
  function holdPointerModifiers(onInterrupt) {
    if (rfb.viewOnly) return () => {};
    const gesture = openGesture(onInterrupt);
    gesture.pressed = pressModifiers(gesture.names());
    return () => {
      if (!gesture.isOpen()) return;
      releaseModifiers(gesture.pressed);
      gesture.close();
    };
  }

  /**
   * True when an open drag needs this modifier to stay down. The drag then owns lifting it, even
   * if something else pressed it first.
   */
  function keptDownByDrag(keysym) {
    const name = REMOTE_MODIFIERS.find((item) => REMOTE_KEYS[item].keysym === keysym);
    if (!name) return false;
    const drag = [...openGestures].find(
      (gesture) => gesture.pressed && gesture.names().includes(name),
    );
    if (!drag) return false;
    if (!drag.pressed.includes(name)) drag.pressed.push(name);
    return true;
  }

  /**
   * Starts a gesture of several wheel steps. Each `run` applies the modifiers captured when the
   * gesture started, with real key down and up around the step, and `shift` adds Shift for a
   * sideways step.
   */
  function startPointerGesture() {
    if (rfb.viewOnly) return { run() {}, end() {} };
    const gesture = openGesture();
    return {
      run(fn, { shift = false } = {}) {
        if (!rfb.viewOnly) runHolding(gesture.names(), shift, fn);
      },
      end: gesture.close,
    };
  }

  /** A key event from noVNC's keyboard handler, which reports presses and lifts separately. */
  function keyEvent(keysym, code, isDown) {
    if (rfb.viewOnly) return;
    if (isModifierKeysym(keysym)) {
      if (isDown) {
        heldByPerson.add(keysym);
        if (down.has(keysym)) return;
        down.set(keysym, code);
      } else {
        heldByPerson.delete(keysym);
        if (keptDownByDrag(keysym)) return;
        down.delete(keysym);
      }
      rfb.sendKey(keysym, code, isDown);
      return;
    }
    if (!isDown) {
      rfb.sendKey(heldKeys.get(keysym) ?? keysym, code, false);
      if (heldKeys.delete(keysym) && heldKeys.size === 0) {
        // An open drag takes over any modifier it still needs, and lifts it when it ends.
        releaseModifiers(heldModifiers.filter((name) => !keptDownByDrag(REMOTE_KEYS[name].keysym)));
        heldModifiers = [];
      }
      return;
    }
    const names = activeModifiers();
    if (names.length === 0) {
      rfb.sendKey(keysym, code, true);
      return;
    }
    // A real Shift already makes noVNC send the shifted keysym. A held one has to ask for it.
    const sent = names.includes("Shift") ? shiftedKeysym(keysym, lookupKeysym) : keysym;
    heldModifiers.push(...pressModifiers(names));
    heldKeys.set(keysym, sent);
    rfb.sendKey(sent, code, true);
  }

  /**
   * Runs `fn` with nothing held on the remote, for a key that must reach it unmodified, then
   * presses back what was down. Held modifiers are neither used nor let go.
   */
  function withoutModifiers(fn) {
    if (rfb.viewOnly) return;
    const wasDown = [...down];
    for (const [keysym, code] of [...wasDown].reverse()) rfb.sendKey(keysym, code, false);
    try {
      fn();
    } finally {
      for (const [keysym, code] of wasDown) rfb.sendKey(keysym, code, true);
    }
  }

  /**
   * Lifts every modifier, lets go of every held one and stops repeat. Safe to call at any time.
   * With `keepHeld` the held ones stay held, since none of them is down while it waits.
   */
  function releaseAll(options) {
    stopRepeat();
    const failures = [];
    for (const gesture of [...openGestures]) {
      try {
        gesture.onInterrupt?.();
      } catch (error) {
        failures.push(error);
      }
    }
    liftEverything({ keepHeld: options?.keepHeld === true });
    if (failures.length > 0) throw failures[0];
  }

  /**
   * The phone keyboard closed. Held modifiers stay held. Keys it was holding come up, because
   * their lift can no longer arrive, but a drag keeps what it holds.
   */
  function keyboardClosed() {
    stopRepeat();
    heldKeys.clear();
    heldModifiers = [];
    heldByPerson.clear();
    for (const [keysym, code] of [...down].reverse()) {
      if (keptDownByDrag(keysym)) continue;
      down.delete(keysym);
      rfb.sendKey(keysym, code, false);
    }
  }

  function liftEverything({ keepHeld }) {
    openGestures.clear();
    heldKeys.clear();
    heldModifiers = [];
    heldByPerson.clear();
    const stillDown = [...down].reverse();
    down.clear();
    for (const [keysym, code] of stillDown) rfb.sendKey(keysym, code, false);
    if (keepHeld) return;
    let changed = false;
    for (const [name, isHeld] of held) {
      if (!isHeld) continue;
      held.set(name, false);
      changed = true;
    }
    if (changed) notify();
  }

  return {
    tap,
    startRepeat,
    stopRepeat,
    toggleModifier,
    modifierHeld: (name) => held.get(name) === true,
    applyToTap,
    withPointerModifiers,
    holdPointerModifiers,
    startPointerGesture,
    withoutModifiers,
    keyEvent,
    releaseAll,
    keyboardClosed,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
