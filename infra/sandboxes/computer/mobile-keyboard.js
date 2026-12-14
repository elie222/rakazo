const DEFAULT_INPUT_LENGTH = 100;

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

const ZOOM_STEPS = [1, 1.5, 2, 3];
// One button press scrolls three noVNC wheel steps (50px each).
const SCROLL_STEP = 150;
const VIEW_MARGIN = 32;

/**
 * Local zoom of the desktop view: a CSS transform on the surface that noVNC does not know
 * about, so callers convert pointer coordinates with toCanvas() before handing them to noVNC.
 */
function createViewZoom(surface) {
  let zoom = 1;
  let panX = 0;
  let panY = 0;
  // The surface's untransformed box, in client coordinates.
  const box = () => {
    const rect = surface.getBoundingClientRect();
    return {
      left: rect.left - panX,
      top: rect.top - panY,
      width: surface.clientWidth,
      height: surface.clientHeight,
    };
  };
  const apply = () => {
    const { width, height } = box();
    panX = Math.min(0, Math.max(width * (1 - zoom), panX));
    panY = Math.min(0, Math.max(height * (1 - zoom), panY));
    surface.style.transformOrigin = "0 0";
    surface.style.transform = zoom === 1 ? "" : `translate(${panX}px, ${panY}px) scale(${zoom})`;
  };
  return {
    refresh: apply,
    // Zoom around a client point so what is under it stays put.
    step(direction, x, y) {
      const index = ZOOM_STEPS.indexOf(zoom) + direction;
      const next = ZOOM_STEPS[Math.max(0, Math.min(ZOOM_STEPS.length - 1, index))];
      if (next === zoom) return;
      const { left, top } = box();
      panX = x - left - (x - left - panX) * (next / zoom);
      panY = y - top - (y - top - panY) * (next / zoom);
      zoom = next;
      apply();
    },
    // Pan so a client point stays in view; returns the point moved with the content.
    follow(x, y, bounds) {
      if (zoom === 1) return { x, y };
      const { left, top, width, height } = box();
      const before = { x: panX, y: panY };
      const overflow = (value, start, size) =>
        Math.min(0, value - start - VIEW_MARGIN) + Math.max(0, value - start - size + VIEW_MARGIN);
      const visibleLeft = Math.max(left, bounds.left);
      const visibleTop = Math.max(top, bounds.top);
      const visibleRight = Math.min(left + width, bounds.right);
      const visibleBottom = Math.min(top + height, bounds.bottom);
      panX -= overflow(x, visibleLeft, visibleRight - visibleLeft);
      panY -= overflow(y, visibleTop, visibleBottom - visibleTop);
      apply();
      return { x: x + panX - before.x, y: y + panY - before.y };
    },
    // noVNC maps a client point with the canvas's on-screen box but its own unzoomed scale.
    toCanvas(x, y, bounds) {
      return { x: bounds.left + (x - bounds.left) / zoom, y: bounds.top + (y - bounds.top) / zoom };
    },
    reset() {
      zoom = 1;
      panX = 0;
      panY = 0;
      surface.style.transform = "";
    },
  };
}

/**
 * Add a relative touch trackpad that drives noVNC's mouse canvas. It starts on.
 *
 * While it is on, every touch belongs to the trackpad, on the desktop or around it: one finger
 * drags the pointer relative to where it is, a tap clicks where it is, two fingers scroll, and a
 * two-finger tap right-clicks. The finger never covers the target. The pointer is drawn here as
 * a large arrow moved on every touchmove, so it stays smooth whatever the network latency.
 * Touches are consumed at the touch level (not pointer capture) so iOS never turns them into
 * compatibility mouse events that noVNC would handle as direct touches. Optional view controls
 * (buttons with data-view="zoom-in|zoom-out|scroll-up|scroll-down") zoom
 * around the pointer, scroll at it; a zoomed view follows the pointer.
 */
export function attachMobileTrackpad(
  rfb,
  {
    button,
    surface,
    pointer,
    viewControls,
    documentTarget = globalThis.document,
    sensitivity = 1.5,
  },
) {
  if (!button || !surface || !documentTarget || rfb.viewOnly) return () => {};

  let enabled = false;
  let touchId = null;
  let lastX = 0;
  let lastY = 0;
  let startX = 0;
  let startY = 0;
  let scrollStartY = 0;
  let twoFingerStart = [];
  let cursorX = null;
  let cursorY = null;
  let moved = false;
  let twoFinger = false;
  let scrollY = 0;
  let scrolled = false;
  let previousBounds = null;
  const view = createViewZoom(surface);

  const canvas = () => surface.querySelector("canvas");
  const clampToCanvas = (x, y) => {
    const bounds = canvas()?.getBoundingClientRect();
    if (!bounds) return null;
    return {
      x: Math.max(bounds.left, Math.min(bounds.right - 1, x)),
      y: Math.max(bounds.top, Math.min(bounds.bottom - 1, y)),
    };
  };
  // While a button is down, noVNC covers the page with a capture overlay and only releases it
  // when a mouseup reaches that overlay (the canvas handler stops propagation). A synthetic
  // mouseup must therefore go to the overlay, which forwards it to the canvas and releases.
  const captureOverlay = () => {
    const overlay = documentTarget.getElementById?.("noVNC_mouse_capture_elem");
    return overlay && overlay.style?.display !== "none" ? overlay : null;
  };
  const canvasPoint = () => {
    const bounds = canvas()?.getBoundingClientRect();
    if (!bounds || cursorX == null || cursorY == null) return null;
    return view.toCanvas(cursorX, cursorY, bounds);
  };
  const mouse = (type, buttonNumber = 0) => {
    const target = (type === "mouseup" && captureOverlay()) || canvas();
    const point = canvasPoint();
    if (!target || !point) return;
    target.dispatchEvent(
      new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX: point.x,
        clientY: point.y,
        button: buttonNumber,
        buttons: type === "mousedown" ? (buttonNumber === 2 ? 2 : 1) : 0,
      }),
    );
  };
  const click = (buttonNumber) => {
    mouse("mousedown", buttonNumber);
    mouse("mouseup", buttonNumber);
  };
  // noVNC turns every 50px of wheel delta into one scroll step at the pointer.
  const wheel = (deltaY) => {
    const target = canvas();
    const point = canvasPoint();
    if (!target || !point) return;
    target.dispatchEvent(
      new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        clientX: point.x,
        clientY: point.y,
        deltaY,
        deltaMode: 0,
      }),
    );
  };
  const showPointer = () => {
    if (!pointer) return;
    const hidden = !enabled || cursorX == null;
    pointer.toggleAttribute("hidden", hidden);
    if (!hidden) pointer.style.transform = `translate(${cursorX}px, ${cursorY}px)`;
  };
  const positionCursor = (deltaX = 0, deltaY = 0) => {
    const target = canvas();
    if (!target) return;
    const bounds = target.getBoundingClientRect();
    if (bounds.width <= 0 || bounds.height <= 0) return;
    cursorX ??= bounds.left + bounds.width / 2;
    cursorY ??= bounds.top + bounds.height / 2;
    const shown = view.follow(
      cursorX + deltaX * sensitivity,
      cursorY + deltaY * sensitivity,
      bounds,
    );
    const next = clampToCanvas(shown.x, shown.y);
    if (!next) return;
    cursorX = next.x;
    cursorY = next.y;
    previousBounds = target.getBoundingClientRect();
    showPointer();
    mouse("mousemove");
  };
  const setEnabled = (next) => {
    enabled = next;
    touchId = null;
    twoFinger = false;
    const label = enabled ? "Use direct touch" : "Use trackpad";
    button.setAttribute("aria-pressed", String(enabled));
    button.setAttribute("aria-label", label);
    button.setAttribute("title", label);
    button.classList.toggle("active", enabled);
    surface.classList.toggle("trackpad-active", enabled);
    if (viewControls) viewControls.hidden = !enabled;
    // noVNC's own touch handling does not know about the zoom.
    if (!enabled) view.reset();
    if (enabled) positionCursor();
    showPointer();
  };
  const onButtonClick = () => setEnabled(!enabled);
  const onViewClick = (event) => {
    const action = event.target?.closest?.("[data-view]")?.dataset.view;
    if (!enabled || cursorX == null || cursorY == null) return;
    if (action === "scroll-up" || action === "scroll-down") {
      wheel(action === "scroll-up" ? -SCROLL_STEP : SCROLL_STEP);
    } else if (action === "zoom-in" || action === "zoom-out") {
      view.step(action === "zoom-in" ? 1 : -1, cursorX, cursorY);
      positionCursor();
    }
  };
  // The canvas only exists once noVNC connects; show the pointer then.
  const onConnect = () => {
    const target = canvas();
    if (target) resizeObserver?.observe(target);
    if (enabled) positionCursor();
  };
  const consume = (event) => {
    event.preventDefault();
    event.stopPropagation();
  };
  const changedTouch = (event, identifier) =>
    Array.from(event.changedTouches ?? []).find((touch) => touch.identifier === identifier);
  const surfaceTouches = (event) =>
    typeof surface.contains === "function"
      ? Array.from(event.touches ?? []).filter((touch) => surface.contains(touch.target))
      : Array.from(event.targetTouches ?? event.touches ?? []);
  const averageY = (touches) => (touches[0].clientY + touches[1].clientY) / 2;
  const onTouchStart = (event) => {
    if (!enabled) return;
    consume(event);
    const touches = surfaceTouches(event);
    if (touches.length >= 2) {
      // A second finger turns the gesture into a scroll; it never moves or clicks.
      if (!twoFinger) {
        scrolled = moved && touches.some((touch) => touch.identifier === touchId);
        twoFingerStart = touches.map(({ identifier, clientX, clientY }) => ({
          identifier,
          clientX,
          clientY,
        }));
      }
      if (touches.length > 2) scrolled = true;
      twoFinger = true;
      scrollY = averageY(touches);
      scrollStartY = scrollY;
      return;
    }
    const touch = event.changedTouches?.[0];
    if (!touch) return;
    // A touch whose end was lost never blocks the next one.
    twoFinger = false;
    touchId = touch.identifier;
    lastX = touch.clientX;
    lastY = touch.clientY;
    startX = lastX;
    startY = lastY;
    moved = false;
  };
  const onTouchMove = (event) => {
    if (!enabled) return;
    consume(event);
    if (twoFinger) {
      const touches = surfaceTouches(event);
      if (touches.length < 2) {
        scrolled = true;
        return;
      }
      const y = averageY(touches);
      if (
        Math.abs(scrollStartY - y) > 5 ||
        touches.some((touch) => {
          const start = twoFingerStart.find((item) => item.identifier === touch.identifier);
          return (
            !start || Math.hypot(touch.clientX - start.clientX, touch.clientY - start.clientY) > 5
          );
        })
      )
        scrolled = true;
      if (scrolled) wheel(scrollY - y);
      scrollY = y;
      return;
    }
    if (touchId === null) return;
    const touch = changedTouch(event, touchId);
    if (!touch) return;
    const deltaX = touch.clientX - lastX;
    const deltaY = touch.clientY - lastY;
    if (Math.hypot(touch.clientX - startX, touch.clientY - startY) > 5) moved = true;
    positionCursor(deltaX, deltaY);
    lastX = touch.clientX;
    lastY = touch.clientY;
  };
  const finishTouch = (event, clicks) => {
    if (!enabled) return;
    consume(event);
    if (twoFinger) {
      if (!clicks) scrolled = true;
      if (surfaceTouches(event).length > 0) return;
      twoFinger = false;
      touchId = null;
      if (clicks && !scrolled) click(2);
      return;
    }
    if (touchId === null || !changedTouch(event, touchId)) return;
    touchId = null;
    if (clicks && !moved) click(0);
  };
  const onTouchEnd = (event) => finishTouch(event, true);
  const onTouchCancel = (event) => finishTouch(event, false);
  // A real mouse moving means the person has one, so hand them direct control. Browsers also
  // send still moves of their own (Chromium does after a page lays out), which mean nothing.
  const onMouseMove = (event) => {
    if (event.isTrusted && enabled && (event.movementX || event.movementY)) setEnabled(false);
  };
  const onResize = () => {
    const x =
      previousBounds?.width > 0 && cursorX != null
        ? (cursorX - previousBounds.left) / previousBounds.width
        : 0.5;
    const y =
      previousBounds?.height > 0 && cursorY != null
        ? (cursorY - previousBounds.top) / previousBounds.height
        : 0.5;
    view.refresh();
    const bounds = canvas()?.getBoundingClientRect();
    if (!bounds || bounds.width <= 0 || bounds.height <= 0) return;
    cursorX = bounds.left + x * bounds.width;
    cursorY = bounds.top + y * bounds.height;
    previousBounds = bounds;
    showPointer();
  };
  const resizeObserver =
    typeof ResizeObserver === "undefined" ? null : new ResizeObserver(onResize);
  resizeObserver?.observe(surface);
  const initialCanvas = canvas();
  if (initialCanvas) resizeObserver?.observe(initialCanvas);
  const listen = { capture: true, passive: false };

  button.hidden = false;
  button.addEventListener("click", onButtonClick);
  viewControls?.addEventListener("click", onViewClick);
  surface.addEventListener("mousemove", onMouseMove, true);
  surface.addEventListener("touchstart", onTouchStart, listen);
  surface.addEventListener("touchmove", onTouchMove, listen);
  surface.addEventListener("touchend", onTouchEnd, listen);
  surface.addEventListener("touchcancel", onTouchCancel, listen);
  rfb.addEventListener?.("connect", onConnect);
  setEnabled(true);

  return () => {
    resizeObserver?.disconnect();
    surface.removeEventListener("mousemove", onMouseMove, true);
    button.removeEventListener("click", onButtonClick);
    viewControls?.removeEventListener("click", onViewClick);
    surface.removeEventListener("touchstart", onTouchStart, listen);
    surface.removeEventListener("touchmove", onTouchMove, listen);
    surface.removeEventListener("touchend", onTouchEnd, listen);
    surface.removeEventListener("touchcancel", onTouchCancel, listen);
    rfb.removeEventListener?.("connect", onConnect);
    surface.classList.remove("trackpad-active");
    view.reset();
    if (viewControls) viewControls.hidden = true;
    pointer?.toggleAttribute("hidden", true);
  };
}

const CONTROL_KEYSYM = 0xffe3;
const CONTROL_CODE = "ControlLeft";
const MOBILE_KEYS = {
  Escape: [0xff1b, "Escape"],
  Tab: [0xff09, "Tab"],
  Return: [0xff0d, "Enter"],
  ArrowLeft: [0xff51, "ArrowLeft"],
  ArrowUp: [0xff52, "ArrowUp"],
  ArrowRight: [0xff53, "ArrowRight"],
  ArrowDown: [0xff54, "ArrowDown"],
};

// Shift, Control, Alt, Meta, Super and Hyper: a latched Ctrl waits for the next other key.
const isModifierKeysym = (keysym) => keysym >= 0xffe1 && keysym <= 0xffee;

function keyNameFromEvent(event) {
  const target = event?.target?.closest?.("[data-key]") || event?.target;
  const name = target?.getAttribute?.("data-key");
  return typeof name === "string" ? name : "";
}

/**
 * Connect a text field to noVNC so touch keyboards can type into the remote
 * desktop, and expose Esc, Tab, Ctrl, and arrows.
 * The native app sets `window.__autobotsNativeKeys` and calls `autobotsComputerKeyboard.run`.
 */
export function attachMobileKeyboard(
  rfb,
  {
    button,
    input,
    keyBar,
    Keyboard,
    backspaceKeysym,
    lookupKeysym,
    pasteText,
    documentTarget = globalThis.document,
    windowTarget = documentTarget?.defaultView ?? globalThis,
  },
) {
  if (!button || !input || !Keyboard || !documentTarget || rfb.viewOnly) return () => {};

  let lastValue = "";
  // What the remote computer has been sent; lastValue can differ while an IME composes at a moved caret.
  let sentValue = "";
  let closeOnButtonClick = false;
  let controlLatched = false;
  let keyboardTouchAt = 0;
  let keyTouchAt = 0;
  const pageChrome = !windowTarget?.__autobotsNativeKeys;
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
  const namedKey = (name) => {
    if (name === "Backspace") return [backspaceKeysym, "Backspace"];
    return MOBILE_KEYS[name] ?? null;
  };
  const controlButton = () => keyBar?.querySelector?.('[data-key="Control"]');
  const setControlLatched = (next) => {
    controlLatched = next;
    const control = controlButton();
    control?.setAttribute?.("aria-pressed", String(next));
    control?.classList?.toggle?.("active", next);
  };
  const sendTap = (keysym, code, explicitControl) => {
    if (keysym == null) return;
    const latched = controlLatched;
    const control = Boolean(explicitControl) || latched;
    if (control) rfb.sendKey(CONTROL_KEYSYM, CONTROL_CODE, true);
    if (control) {
      rfb.sendKey(keysym, code, true);
      rfb.sendKey(keysym, code, false);
    } else {
      rfb.sendKey(keysym, code);
    }
    if (control) rfb.sendKey(CONTROL_KEYSYM, CONTROL_CODE, false);
    if (latched) setControlLatched(false);
  };
  // Keys that noVNC turns into keysyms on keydown. A latched Ctrl is held from the press until the
  // key is released, as on a physical keyboard, so noVNC's keyup releases both.
  const heldControlKeys = new Set();
  // A keyup that never arrives must not leave Ctrl pressed on the remote past the keyboard.
  const releaseHeldControl = () => {
    if (heldControlKeys.size === 0) return;
    heldControlKeys.clear();
    rfb.sendKey(CONTROL_KEYSYM, CONTROL_CODE, false);
  };
  const sendKeyEvent = (keysym, code, down) => {
    if (!down) {
      rfb.sendKey(keysym, code, false);
      if (heldControlKeys.delete(keysym) && heldControlKeys.size === 0) {
        rfb.sendKey(CONTROL_KEYSYM, CONTROL_CODE, false);
      }
      return;
    }
    if (controlLatched && !isModifierKeysym(keysym)) {
      setControlLatched(false);
      if (heldControlKeys.size === 0) rfb.sendKey(CONTROL_KEYSYM, CONTROL_CODE, true);
      heldControlKeys.add(keysym);
    }
    rfb.sendKey(keysym, code, true);
  };
  const insertText = (text, explicitControl) => {
    if (typeof text !== "string" || !text) return;
    for (const character of text) {
      if (character === "\n" || character === "\r") {
        const key = namedKey("Return");
        sendTap(key[0], key[1], explicitControl);
        continue;
      }
      sendTap(lookupKeysym(character.codePointAt(0)), undefined, explicitControl);
    }
  };
  const repeatBackspace = (count) => {
    const times = Number(count);
    if (!Number.isInteger(times) || times < 1) return;
    const capped = Math.min(times, 500);
    for (let index = 0; index < capped; index += 1) sendTap(backspaceKeysym, "Backspace");
  };
  const run = (command) => {
    if (!command || typeof command !== "object") return;
    if (command.type === "text" || command.type === "char") {
      insertText(command.text, command.control === true);
      return;
    }
    if (command.type === "backspace") {
      repeatBackspace(command.count);
      return;
    }
    if (command.type !== "key") return;
    const key = namedKey(command.name);
    if (!key) return;
    sendTap(key[0], key[1], command.control === true);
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
  };
  // iOS only shows the keyboard when focus happens inside the touch, and click is too late.
  const onKeyboardTouchEnd = (event) => {
    keyboardTouchAt = Date.now();
    if (event.cancelable) event.preventDefault();
    toggleKeyboard();
  };
  const onKeyboardClick = () => {
    if (Date.now() - keyboardTouchAt < 700) return;
    toggleKeyboard();
  };
  const onFocus = () => setOpen(true);
  const onBlur = () => {
    releaseHeldControl();
    setOpen(false);
  };
  const onInput = (event) => {
    if (!lastValue) resetInput();
    let newValue = event.target.value;
    const changes = mobileInputChanges(lastValue, newValue, event.target.selectionStart);
    if (
      typeof pasteText === "function" &&
      event.inputType === "insertFromPaste" &&
      changes.text &&
      pasteText(changes.text)
    ) {
      resetInput();
      return;
    }
    repeatBackspace(changes.backspaces);
    insertText(changes.text, false);

    const sent = Array.from(sentValue);
    sentValue = sent.slice(0, sent.length - changes.backspaces).join("") + changes.text;
    if (!composing && !event.isComposing) {
      // Keep the local history in the same order as the remote keys, even if input beat
      // selectionchange to a caret moved by the phone keyboard.
      newValue = sentValue;
      if (input.value !== newValue) input.value = newValue;
      restoreCaret();
    }
    if (newValue.length > 2 * DEFAULT_INPUT_LENGTH) {
      resetInput();
    } else if (newValue.length < 1) {
      resetInput();
      input.blur();
      setTimeout(() => input.focus(), 0);
    } else {
      lastValue = newValue;
    }
  };
  const activateKey = (name) => {
    if (name === "Control") {
      setControlLatched(!controlLatched);
      return;
    }
    const key = namedKey(name);
    if (!key) return;
    sendTap(key[0], key[1], false);
  };
  const onKeyPointerDown = (event) => {
    if (!keyNameFromEvent(event)) return;
    event.preventDefault();
  };
  const onKeyTouchEnd = (event) => {
    const name = keyNameFromEvent(event);
    if (!name) return;
    keyTouchAt = Date.now();
    if (event.cancelable) event.preventDefault();
    activateKey(name);
  };
  const onKeyClick = (event) => {
    const name = keyNameFromEvent(event);
    if (!name || Date.now() - keyTouchAt < 700) return;
    event.preventDefault?.();
    activateKey(name);
  };
  const isChromeTarget = (target) => {
    if (target === button || button.contains?.(target)) return true;
    if (button.parentElement?.contains?.(target)) return true;
    if (keyBar && (target === keyBar || keyBar.contains?.(target))) return true;
    return false;
  };
  const keepOpen = (event) => {
    if (documentTarget.activeElement !== input) return;
    // Let chrome controls (keyboard, paste, trackpad, keys) receive the tap.
    if (isChromeTarget(event.target)) return;
    event.preventDefault();
  };
  // Touch/pointer first: blur can run before a synthesized mousedown on mobile.
  const keepOpenEvents = ["pointerdown", "touchstart", "mousedown"];

  resetInput();
  const keyboard = new Keyboard(input);
  keyboard.onkeyevent = sendKeyEvent;
  keyboard.grab();
  if (pageChrome) {
    button.hidden = false;
    if (keyBar) keyBar.hidden = false;
  } else {
    input.setAttribute("aria-hidden", "true");
  }
  if (windowTarget) windowTarget.autobotsComputerKeyboard = { run };
  for (const type of keepOpenEvents) button.addEventListener(type, onButtonPressStart);
  button.addEventListener("touchend", onKeyboardTouchEnd, { passive: false });
  button.addEventListener("click", onKeyboardClick);
  input.addEventListener("input", onInput);
  documentTarget.addEventListener("selectionchange", restoreCaret);
  input.addEventListener("compositionstart", onCompositionStart);
  input.addEventListener("compositionend", onCompositionEnd);
  input.addEventListener("focus", onFocus);
  input.addEventListener("blur", onBlur);
  if (keyBar) {
    for (const type of keepOpenEvents) {
      keyBar.addEventListener(type, onKeyPointerDown, { passive: false });
    }
    keyBar.addEventListener("touchend", onKeyTouchEnd, { passive: false });
    keyBar.addEventListener("click", onKeyClick);
  }
  visualViewport?.addEventListener("resize", updateVisibleViewport);
  visualViewport?.addEventListener("scroll", updateVisibleViewport);
  for (const type of keepOpenEvents) {
    documentTarget.documentElement.addEventListener(type, keepOpen, true);
  }

  return () => {
    releaseHeldControl();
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
    if (keyBar) {
      for (const type of keepOpenEvents) keyBar.removeEventListener(type, onKeyPointerDown);
      keyBar.removeEventListener("touchend", onKeyTouchEnd);
      keyBar.removeEventListener("click", onKeyClick);
    }
    visualViewport?.removeEventListener("resize", updateVisibleViewport);
    visualViewport?.removeEventListener("scroll", updateVisibleViewport);
    viewportRoot.classList.remove("mobile-keyboard-open");
    clearVisibleViewport();
    for (const type of keepOpenEvents) {
      documentTarget.documentElement.removeEventListener(type, keepOpen, true);
    }
    if (windowTarget) delete windowTarget.autobotsComputerKeyboard;
  };
}
