import { isMultiLineText } from "./clipboard-bridge.js";
import { createRemoteKeys, isRepeatingKey, REMOTE_KEYS, REMOTE_MODIFIERS } from "./remote-keys.js";

const DEFAULT_INPUT_LENGTH = 100;
// A touch is followed by a synthesized click, which must not act a second time.
const SYNTHETIC_CLICK_MS = 700;
// On a Keys panel that scrolls, a held key starts after this long, so a swipe presses nothing.
const SCROLL_INTENT_MS = 120;

const isHighSurrogate = (code) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code) => code >= 0xdc00 && code <= 0xdfff;

/**
 * Return the remote key changes represented by a mobile input event. The remote receives one key
 * per code point, so Backspaces are counted in code points (one emoji is one Backspace) and the
 * changed text never starts with half of a surrogate pair.
 */
export function mobileInputChanges(oldValue, newValue, selectionStart = newValue.length) {
  // Space-bar caret gestures can leave unchanged text after the edit. It is local context,
  // not text to delete and retype on the remote computer.
  let suffix = 0;
  const caret = selectionStart ?? newValue.length;
  while (
    newValue.length - suffix > caret &&
    suffix < oldValue.length &&
    oldValue.charCodeAt(oldValue.length - suffix - 1) ===
      newValue.charCodeAt(newValue.length - suffix - 1)
  ) {
    suffix += 1;
  }
  if (suffix > 0 && isLowSurrogate(newValue.charCodeAt(newValue.length - suffix))) suffix -= 1;
  const newLength = newValue.length - suffix;
  const oldLength = oldValue.length - suffix;
  const limit = Math.min(oldLength, newLength);
  let prefix = 0;
  while (prefix < limit && oldValue.charCodeAt(prefix) === newValue.charCodeAt(prefix)) {
    prefix += 1;
  }
  // A change that starts between the halves of a pair keeps the whole pair in the change.
  if (
    prefix > 0 &&
    isHighSurrogate(oldValue.charCodeAt(prefix - 1)) &&
    (isLowSurrogate(oldValue.charCodeAt(prefix)) || isLowSurrogate(newValue.charCodeAt(prefix)))
  ) {
    prefix -= 1;
  }

  return {
    backspaces: Array.from(oldValue.slice(prefix, oldLength)).length,
    text: newValue.slice(prefix, newLength),
  };
}

/** True for browsers that can present a touch keyboard. */
export function isTouchBrowser(navigatorLike = globalThis.navigator, windowLike = globalThis) {
  return Boolean(navigatorLike?.maxTouchPoints > 0 || "ontouchstart" in windowLike);
}

function keyNameFromEvent(event) {
  const target = event?.target?.closest?.("[data-key]") || event?.target;
  const name = target?.getAttribute?.("data-key");
  return typeof name === "string" ? name : "";
}

/**
 * Wires the Keys panel to the remote keys: a tap sends its key with the held modifiers, a modifier
 * holds or lets go, and an arrow, Backspace or Delete repeats while it is held. With a mouse it is
 * the panel alone, without a phone keyboard. Returns a function that removes it.
 */
export function attachRemoteKeyBar(keyBar, { keys, documentTarget = globalThis.document }) {
  if (!keyBar || !keys || !documentTarget) return () => {};
  // Touch first: a press on a key must not take focus, which would close the phone keyboard.
  const pressEvents = ["pointerdown", "touchstart", "mousedown"];
  let keyTouchAt = 0;
  // The press driving the repeat. Only that pointer's lift or cancel ends it.
  let repeating = null;
  // A press on a scrolling panel that may still turn out to be a swipe.
  let pendingPress = null;
  // The latest press on a key. If it scrolled the panel or was cancelled, its touchend is not a tap.
  let pressPointerId = null;
  let pressVoided = false;
  // Pointer id to key, for presses that sent their key on the way down. Their touchend or click
  // sends nothing, however long the finger stayed.
  const sentPresses = new Map();

  const activateKey = (name) => {
    if (REMOTE_MODIFIERS.includes(name)) keys.toggleModifier(name);
    else keys.tap(name);
  };
  const panelScrolls = () => keyBar.scrollHeight > keyBar.clientHeight;
  const trackRepeat = (name, pointerId, key, stop) => {
    sentPresses.set(pointerId, name);
    repeating = { name, pointerId, key, stop };
  };
  const dropPendingPress = () => {
    pendingPress?.drop();
    pendingPress = null;
  };
  const onKeyPointerDown = (event) => {
    const name = keyNameFromEvent(event);
    if (!name) return;
    // Cancelling the touch itself would stop the panel from scrolling under it.
    if (event.type !== "touchstart" || !panelScrolls()) event.preventDefault();
    if (event.type !== "pointerdown") return;
    pressPointerId = event.pointerId;
    pressVoided = false;
    sentPresses.delete(event.pointerId);
    if (!isRepeatingKey(name)) return;
    const { pointerId } = event;
    const key = event.target?.closest?.("[data-key]") ?? event.target;
    dropPendingPress();
    if (event.pointerType === "touch" && panelScrolls()) {
      const press = { name, pointerId, key };
      press.drop = keys.startRepeat(name, {
        delay: SCROLL_INTENT_MS,
        onStart: () => {
          pendingPress = null;
          trackRepeat(name, pointerId, key, press.drop);
        },
        // Blur, a hidden page, a closed panel or a moved layout ended it, so its lift sends nothing.
        onCancel: () => {
          pendingPress = null;
          if (pressPointerId === pointerId) pressVoided = true;
        },
      });
      pendingPress = press;
      return;
    }
    trackRepeat(name, pointerId, key, keys.startRepeat(name));
  };
  const stopKeyRepeat = () => {
    repeating?.stop();
    repeating = null;
  };
  const isOffKey = (event, key) => {
    const box = key?.getBoundingClientRect?.();
    if (!box) return false;
    const { clientX: x, clientY: y } = event;
    return x < box.left || x > box.right || y < box.top || y > box.bottom;
  };
  // A touch stays captured by its key, so sliding off it fires no leave event.
  const onKeyPointerMove = (event) => {
    if (pendingPress?.pointerId === event.pointerId && isOffKey(event, pendingPress.key)) {
      dropPendingPress();
    }
    if (repeating?.pointerId === event.pointerId && isOffKey(event, repeating.key)) {
      stopKeyRepeat();
    }
  };
  const onKeyPointerEnd = (event) => {
    if (pendingPress?.pointerId === event.pointerId) dropPendingPress();
    // The browser cancels a press when it takes the touch over to scroll.
    if (event.type === "pointercancel" && event.pointerId === pressPointerId) pressVoided = true;
    if (repeating && repeating.pointerId === event.pointerId) stopKeyRepeat();
    const name = sentPresses.get(event.pointerId);
    if (name === undefined) return;
    // A cancelled press gets no touchend or click, and neither does a mouse released off its key.
    const noFollowUp =
      event.type === "pointercancel" ||
      (event.pointerType === "mouse" && keyNameFromEvent(event) !== name);
    if (noFollowUp) sentPresses.delete(event.pointerId);
  };
  const takeSentPress = (name) => {
    for (const [pointerId, sentName] of sentPresses) {
      if (sentName !== name) continue;
      sentPresses.delete(pointerId);
      return true;
    }
    return false;
  };
  const onKeyTouchEnd = (event) => {
    const name = keyNameFromEvent(event);
    if (!name) return;
    keyTouchAt = Date.now();
    if (event.cancelable) event.preventDefault();
    // A backstop for a lost pointerup: no press may outlive the last finger on its key.
    if (!event.targetTouches?.length) {
      if (pendingPress?.name === name) dropPendingPress();
      if (repeating?.name === name) stopKeyRepeat();
    }
    if (pressVoided) {
      pressVoided = false;
      return;
    }
    if (!takeSentPress(name)) activateKey(name);
  };
  const onKeyBarScroll = () => {
    pressVoided = true;
    dropPendingPress();
  };
  const onKeyClick = (event) => {
    const name = keyNameFromEvent(event);
    if (!name || Date.now() - keyTouchAt < SYNTHETIC_CLICK_MS) return;
    event.preventDefault?.();
    if (!takeSentPress(name)) activateKey(name);
  };
  for (const type of pressEvents) {
    keyBar.addEventListener(type, onKeyPointerDown, { passive: false });
  }
  keyBar.addEventListener("touchend", onKeyTouchEnd, { passive: false });
  keyBar.addEventListener("click", onKeyClick);
  keyBar.addEventListener("scroll", onKeyBarScroll);
  documentTarget.addEventListener("pointermove", onKeyPointerMove);
  documentTarget.addEventListener("pointerup", onKeyPointerEnd);
  documentTarget.addEventListener("pointercancel", onKeyPointerEnd);

  return () => {
    dropPendingPress();
    for (const type of pressEvents) keyBar.removeEventListener(type, onKeyPointerDown);
    keyBar.removeEventListener("touchend", onKeyTouchEnd);
    keyBar.removeEventListener("click", onKeyClick);
    keyBar.removeEventListener("scroll", onKeyBarScroll);
    documentTarget.removeEventListener("pointermove", onKeyPointerMove);
    documentTarget.removeEventListener("pointerup", onKeyPointerEnd);
    documentTarget.removeEventListener("pointercancel", onKeyPointerEnd);
  };
}

/**
 * Connect a text field to noVNC so touch keyboards can type into the remote
 * desktop. Named keys and held modifiers go through the shared remote keys.
 * The native app sets `window.__rakazoNativeKeys` and calls `rakazoComputerKeyboard.run`.
 */
export function attachMobileKeyboard(
  rfb,
  {
    button,
    input,
    keyBar,
    chromeRoot,
    keys: sharedKeys,
    Keyboard,
    backspaceKeysym,
    lookupKeysym,
    pasteText,
    onKeyboardChange,
    onKeyboardToggle,
    documentTarget = globalThis.document,
    windowTarget = documentTarget?.defaultView ?? globalThis,
  },
) {
  if (!button || !input || !Keyboard || !documentTarget || rfb.viewOnly) return () => {};

  let lastValue = "";
  // What the remote computer has been sent; lastValue can differ while an IME composes at a moved caret.
  let sentValue = "";
  let closeOnButtonClick = false;
  let keyboardTouchAt = 0;
  // The field blurs itself to reset after being emptied. That is not the person leaving it.
  let refocusing = false;
  const keys = sharedKeys ?? createRemoteKeys(rfb, { lookupKeysym });
  const pageChrome = !windowTarget?.__rakazoNativeKeys;
  const visualViewport = windowTarget?.visualViewport;
  const viewportRoot = documentTarget.documentElement;
  const updateVisibleViewport = () => {
    if (documentTarget.activeElement !== input || !visualViewport) return;
    viewportRoot.style.setProperty("--mobile-visual-height", `${visualViewport.height}px`);
    viewportRoot.style.setProperty("--mobile-visual-top", `${visualViewport.offsetTop}px`);
  };
  const clearVisibleViewport = () => {
    viewportRoot.style.removeProperty("--mobile-visual-height");
    viewportRoot.style.removeProperty("--mobile-visual-top");
  };
  const resetInput = () => {
    input.value = "_".repeat(DEFAULT_INPUT_LENGTH - 1);
    lastValue = input.value;
    sentValue = lastValue;
  };
  const setOpen = (open) => {
    const label = open ? "Hide keyboard" : "Show keyboard";
    button.setAttribute("aria-pressed", String(open));
    button.setAttribute("aria-label", label);
    button.setAttribute("title", label);
    button.classList.toggle("active", open);
    viewportRoot.classList.toggle("mobile-keyboard-open", open);
    // The capture field is invisible; screen readers only meet it while it takes typing.
    if (open) {
      input.removeAttribute("aria-hidden");
      updateVisibleViewport();
    } else {
      input.setAttribute("aria-hidden", "true");
      clearVisibleViewport();
    }
    rfb.focusOnClick = !open;
  };
  // Held modifiers apply to one newly typed character. Longer input is not the person's next key.
  const insertText = (text, { control = false, latched = false } = {}) => {
    if (typeof text !== "string" || !text) return;
    const characters = Array.from(text);
    const options = { control, latched: latched && characters.length === 1 };
    for (const character of characters) {
      if (character === "\n" || character === "\r") {
        keys.applyToTap(REMOTE_KEYS.Return.keysym, REMOTE_KEYS.Return.code, options);
        continue;
      }
      keys.applyToTap(lookupKeysym(character.codePointAt(0)), undefined, options);
    }
  };
  const repeatBackspace = (count, { latched = false } = {}) => {
    const times = Number(count);
    if (!Number.isInteger(times) || times < 1) return;
    const capped = Math.min(times, 500);
    for (let index = 0; index < capped; index += 1) {
      keys.applyToTap(backspaceKeysym, "Backspace", { latched });
    }
  };
  const run = (command) => {
    if (!command || typeof command !== "object") return;
    if (command.type === "text" || command.type === "char") {
      // An autocorrect replacement is not the person's next key, so held modifiers stay out of it.
      insertText(command.text, {
        control: command.control === true,
        latched: command.replacement !== true,
      });
      return;
    }
    if (command.type === "backspace") {
      repeatBackspace(command.count);
      return;
    }
    if (command.type === "keyboard") {
      if (typeof command.open !== "boolean") return;
      if (!command.open) keys.keyboardClosed();
      onKeyboardChange?.(command.open);
      return;
    }
    if (command.type === "paste") {
      // A computer that cannot paste the text itself gets it typed.
      if (typeof command.text === "string" && pasteText && !pasteText(command.text)) {
        insertText(command.text);
      }
      return;
    }
    if (command.type !== "key") return;
    keys.tap(command.name, { control: command.control === true });
  };
  let composing = false;
  const restoreCaret = () => {
    if (composing || documentTarget.activeElement !== input) return;
    const length = input.value.length;
    if (input.selectionStart !== length || input.selectionEnd !== length) {
      input.setSelectionRange?.(length, length);
    }
  };
  const onCompositionStart = () => {
    composing = true;
  };
  const onCompositionEnd = () => {
    composing = false;
    // A final input still on its way normalizes the field itself.
    if (input.value !== lastValue) return;
    if (input.value !== sentValue) input.value = sentValue;
    lastValue = sentValue;
    restoreCaret();
  };
  const show = () => {
    try {
      input.focus({ preventScroll: true });
    } catch {
      input.focus();
    }
    const length = input.value.length;
    input.setSelectionRange?.(length, length);
  };
  const hide = () => input.blur();
  const onButtonPressStart = () => {
    if (documentTarget.activeElement === input) closeOnButtonClick = true;
  };
  const toggleKeyboard = () => {
    const shouldHide = closeOnButtonClick || documentTarget.activeElement === input;
    closeOnButtonClick = false;
    if (shouldHide) hide();
    else show();
    // The dock moves with the keyboard, so a fast second tap could land on the desktop.
    onKeyboardToggle?.();
  };
  // iOS only shows the keyboard when focus happens inside the touch, and click is too late.
  const onKeyboardTouchEnd = (event) => {
    keyboardTouchAt = Date.now();
    if (event.cancelable) event.preventDefault();
    toggleKeyboard();
  };
  const onKeyboardClick = () => {
    if (Date.now() - keyboardTouchAt < SYNTHETIC_CLICK_MS) return;
    toggleKeyboard();
  };
  const onFocus = () => {
    setOpen(true);
    onKeyboardChange?.(true);
  };
  const releaseKeys = () => keys.releaseAll();
  // A tap in the app around the frame, such as its More, takes focus from the frame. Held
  // modifiers are toggles the person sees, so they stay held through it.
  const onWindowBlur = () => keys.releaseAll({ keepHeld: true });
  const onBlur = () => {
    setOpen(false);
    if (refocusing) return;
    keys.keyboardClosed();
    onKeyboardChange?.(false);
  };
  // A locked phone may never report a window blur.
  const onVisibilityChange = () => {
    if (documentTarget.visibilityState === "hidden") releaseKeys();
  };
  const onInput = (event) => {
    if (!lastValue) resetInput();
    let newValue = event.target.value;
    const changes = mobileInputChanges(lastValue, newValue, event.target.selectionStart);
    const typing = !composing && !event.isComposing;
    let pasted = false;
    // Text from a clipboard strip, a suggestion or dictation goes in whole through the clipboard,
    // so its line breaks are not pressed as Enter one by one.
    if (
      typeof pasteText === "function" &&
      changes.text &&
      (event.inputType === "insertFromPaste" || isMultiLineText(changes.text))
    ) {
      // What the input method replaced goes right before the text, and not at all on a refusal.
      // The computer pastes it at the remote caret once it holds it.
      const before = () => repeatBackspace(changes.backspaces);
      pasted = pasteText(changes.text, { before });
      // A closed connection, or a computer that cannot paste the text itself, refuses here, and
      // nothing has been sent for this change yet: it is typed instead.
    }
    // A field reset under a composition would make the input method's next update look like new
    // text, so the field stays as it is until the composition ends.
    if (pasted && typing) {
      resetInput();
      return;
    }
    if (!pasted) {
      // Only a lone deletion outside a composition is the person's own Backspace key.
      const ownBackspace =
        event.inputType === "deleteContentBackward" &&
        changes.backspaces === 1 &&
        !changes.text &&
        typing;
      repeatBackspace(changes.backspaces, { latched: ownBackspace });
      insertText(changes.text, { latched: changes.backspaces === 0 });
    }

    const sent = Array.from(sentValue);
    sentValue = sent.slice(0, sent.length - changes.backspaces).join("") + changes.text;
    if (typing) {
      // Keep the local history in the same order as the remote keys, even if input beat
      // selectionchange to a caret moved by the phone keyboard.
      newValue = sentValue;
      if (input.value !== newValue) input.value = newValue;
      restoreCaret();
    }
    // A long field waits for the composition to end too, for the same reason.
    if (newValue.length > 2 * DEFAULT_INPUT_LENGTH) {
      if (typing) resetInput();
      else lastValue = newValue;
    } else if (newValue.length < 1) {
      resetInput();
      refocusing = true;
      input.blur();
      refocusing = false;
      setTimeout(() => input.focus(), 0);
    } else {
      lastValue = newValue;
    }
  };
  const isChromeTarget = (target) => {
    if (target === button || button.contains?.(target)) return true;
    if (button.parentElement?.contains?.(target)) return true;
    if (keyBar && (target === keyBar || keyBar.contains?.(target))) return true;
    return Boolean(chromeRoot?.contains?.(target));
  };
  const keepOpen = (event) => {
    if (documentTarget.activeElement !== input) return;
    // Let chrome controls (keyboard, trackpad, keys) receive the tap.
    if (isChromeTarget(event.target)) return;
    event.preventDefault();
  };
  // Touch/pointer first: blur can run before a synthesized mousedown on mobile.
  const keepOpenEvents = ["pointerdown", "touchstart", "mousedown"];

  resetInput();
  const keyboard = new Keyboard(input);
  keyboard.onkeyevent = keys.keyEvent;
  keyboard.grab();
  if (pageChrome) {
    button.hidden = false;
  } else {
    input.setAttribute("aria-hidden", "true");
  }
  if (windowTarget) {
    windowTarget.rakazoComputerKeyboard = {
      run,
      capabilities: { paste: typeof pasteText === "function" },
    };
  }
  // The field is the real keyboard signal on the web. The native app sends its own command.
  if (pageChrome) onKeyboardChange?.(false);
  for (const type of keepOpenEvents) button.addEventListener(type, onButtonPressStart);
  button.addEventListener("touchend", onKeyboardTouchEnd, { passive: false });
  button.addEventListener("click", onKeyboardClick);
  input.addEventListener("input", onInput);
  documentTarget.addEventListener("selectionchange", restoreCaret);
  input.addEventListener("compositionstart", onCompositionStart);
  input.addEventListener("compositionend", onCompositionEnd);
  input.addEventListener("focus", onFocus);
  input.addEventListener("blur", onBlur);
  const detachKeyBar = attachRemoteKeyBar(keyBar, { keys, documentTarget });
  documentTarget.addEventListener("visibilitychange", onVisibilityChange);
  windowTarget?.addEventListener?.("blur", onWindowBlur);
  rfb.addEventListener?.("disconnect", releaseKeys);
  visualViewport?.addEventListener("resize", updateVisibleViewport);
  visualViewport?.addEventListener("scroll", updateVisibleViewport);
  for (const type of keepOpenEvents) {
    documentTarget.documentElement.addEventListener(type, keepOpen, true);
  }

  const removeListeners = () => {
    detachKeyBar();
    documentTarget.removeEventListener("visibilitychange", onVisibilityChange);
    windowTarget?.removeEventListener?.("blur", onWindowBlur);
    rfb.removeEventListener?.("disconnect", releaseKeys);
    keyboard.ungrab?.();
    for (const type of keepOpenEvents) button.removeEventListener(type, onButtonPressStart);
    button.removeEventListener("touchend", onKeyboardTouchEnd);
    button.removeEventListener("click", onKeyboardClick);
    input.removeEventListener("input", onInput);
    documentTarget.removeEventListener("selectionchange", restoreCaret);
    input.removeEventListener("compositionstart", onCompositionStart);
    input.removeEventListener("compositionend", onCompositionEnd);
    input.removeEventListener("focus", onFocus);
    input.removeEventListener("blur", onBlur);
    visualViewport?.removeEventListener("resize", updateVisibleViewport);
    visualViewport?.removeEventListener("scroll", updateVisibleViewport);
    viewportRoot.classList.remove("mobile-keyboard-open");
    clearVisibleViewport();
    for (const type of keepOpenEvents) {
      documentTarget.documentElement.removeEventListener(type, keepOpen, true);
    }
    if (windowTarget) delete windowTarget.rakazoComputerKeyboard;
  };

  return () => {
    try {
      releaseKeys();
    } finally {
      removeListeners();
    }
  };
}
