// Keeps the screen connected through what a phone does to a page. Android can freeze a page and
// kill its socket when the person switches apps, and a socket can look open long after it died.
// noVNC cannot reconnect an RFB object, so this stands in for one and replaces the real one behind
// it. Everything holding `rfb` keeps working, and the view keeps its zoom and position.

const FORWARDED_EVENTS = [
  "connect",
  "disconnect",
  "clipboard",
  "credentialsrequired",
  "securityfailure",
  "capabilities",
  "desktopname",
  "bell",
];
const RETRY_DELAYS_MS = [0, 250, 500, 1000, 2000, 3000];
// Visible time spent failing before the person is told. Time in another app does not count.
const GIVE_UP_MS = 30_000;
// A socket can survive a short switch. After this long away it is not trusted.
const RECONNECT_AFTER_HIDDEN_MS = 4000;
// The last picture stays under the new connection until its first full frame has landed.
const HOLD_AFTER_CONNECT_MS = 1500;
const HELD_IMAGE_QUALITY = 0.9;
// A reconnect that has not finished by then is started again.
const ATTEMPT_TIMEOUT_MS = 10_000;
const VIEW_REPORT_MS = 250;

/**
 * @param {{ RFB: new (target: any, url: string) => any, target: any, url: string, documentTarget?: any, windowTarget?: any }} options
 */
export function createResilientRfb({
  RFB,
  target,
  url,
  documentTarget = globalThis.document,
  windowTarget = documentTarget?.defaultView ?? globalThis,
}) {
  const events = new EventTarget();
  const settings = new Map();
  let current = null;
  let forwarders = [];
  let live = false;
  let everConnected = false;
  let refused = false;
  let closed = false;
  let attempt = 0;
  let troubleSince = null;
  let hiddenAt = null;
  let retryTimer = null;
  let releaseTimer = null;
  let attemptTimer = null;
  let waitingForPage = false;
  // The connection that has drawn a full picture, which is the only one worth holding.
  let drawn = null;
  // Typing went to the screen, so a new connection takes the keyboard back.
  let screenHadFocus = false;
  // The screen shows an old picture until a new connection is up, so the person is told once.
  let reconnecting = false;

  const pageHidden = () => documentTarget?.visibilityState === "hidden";
  const emit = (type, detail) => events.dispatchEvent(new CustomEvent(type, { detail }));

  function clearRetry() {
    if (retryTimer !== null) clearTimeout(retryTimer);
    retryTimer = null;
  }

  function holdPicture(instance) {
    // A connection that goes before its first full frame must not release a picture held for it.
    clearTimeout(releaseTimer);
    const canvas = instance._canvas;
    if (instance !== drawn || !canvas?.width || !canvas.height) return;
    try {
      const picture = canvas.toDataURL("image/jpeg", HELD_IMAGE_QUALITY);
      target.style.backgroundImage = `url("${picture}")`;
      target.style.backgroundSize = "100% 100%";
      target.style.backgroundRepeat = "no-repeat";
    } catch {
      // Without a picture the screen is only dark for a moment.
    }
  }

  function releasePicture() {
    target.style.backgroundImage = "";
    target.style.backgroundSize = "";
    target.style.backgroundRepeat = "";
  }

  function retire() {
    for (const [type, listener] of forwarders) current?.removeEventListener?.(type, listener);
    forwarders = [];
  }

  function startReconnecting() {
    if (reconnecting || closed) return;
    reconnecting = true;
    emit("reconnecting", {});
  }

  function onConnected(instance) {
    live = true;
    everConnected = true;
    reconnecting = false;
    attempt = 0;
    troubleSince = null;
    clearTimeout(attemptTimer);
    clearTimeout(releaseTimer);
    releaseTimer = setTimeout(() => {
      drawn = instance;
      releasePicture();
    }, HOLD_AFTER_CONNECT_MS);
    if (screenHadFocus) instance.focus?.();
    emit("connect", {});
  }

  function giveUp(detail) {
    clearRetry();
    reconnecting = false;
    releasePicture();
    emit("connectionlost", detail ?? {});
  }

  function scheduleRetry() {
    clearRetry();
    if (closed) return;
    if (pageHidden()) {
      waitingForPage = true;
      return;
    }
    const now = Date.now();
    troubleSince ??= now;
    if (now - troubleSince >= GIVE_UP_MS) {
      giveUp({ clean: false });
      return;
    }
    const delay = RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)];
    attempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      open();
    }, delay);
  }

  function onDropped(instance, detail) {
    if (instance !== current) return;
    clearTimeout(attemptTimer);
    const wasLive = live;
    live = false;
    if (wasLive) holdPicture(instance);
    retire();
    if (wasLive || !everConnected) emit("disconnect", detail);
    if (closed) return;
    if (!everConnected || refused) giveUp(detail);
    else {
      startReconnecting();
      scheduleRetry();
    }
  }

  function open() {
    if (closed) return;
    const instance = new RFB(target, url);
    current = instance;
    // Let the held picture show through until the new connection has drawn over it.
    if (everConnected) instance.background = "transparent";
    for (const [name, value] of settings) instance[name] = value;
    forwarders = FORWARDED_EVENTS.map((type) => {
      let listener;
      if (type === "connect") listener = () => onConnected(instance);
      else if (type === "disconnect") listener = (event) => onDropped(instance, event.detail);
      else {
        listener = (event) => {
          if (type === "securityfailure") refused = true;
          emit(type, event.detail);
        };
      }
      instance.addEventListener(type, listener);
      return [type, listener];
    });
    clearTimeout(attemptTimer);
    // noVNC never gives up on a socket that opens slowly or a server that stays silent.
    if (everConnected) {
      attemptTimer = setTimeout(() => abandonAttempt(instance), ATTEMPT_TIMEOUT_MS);
    }
  }

  function abandonAttempt(instance) {
    if (closed || instance !== current || live) return;
    retire();
    try {
      instance.disconnect();
    } catch {
      // Nothing was open to close.
    }
    scheduleRetry();
  }

  /** Drops whatever connection there is and opens a new one at once. */
  function replaceConnection() {
    clearRetry();
    const instance = current;
    const wasLive = live;
    live = false;
    if (wasLive) holdPicture(instance);
    retire();
    try {
      instance?.disconnect();
    } catch {
      // A socket that already died has nothing left to close.
    }
    if (wasLive) emit("disconnect", { clean: false });
    startReconnecting();
    attempt = 0;
    troubleSince = null;
    open();
  }

  function onVisibility() {
    if (closed) return;
    if (pageHidden()) {
      hiddenAt = Date.now();
      if (retryTimer !== null) {
        clearRetry();
        waitingForPage = true;
      }
      return;
    }
    const away = hiddenAt === null ? 0 : Date.now() - hiddenAt;
    hiddenAt = null;
    if (!everConnected) return;
    if (waitingForPage || !live || away >= RECONNECT_AFTER_HIDDEN_MS) {
      waitingForPage = false;
      replaceConnection();
    }
  }

  function onOnline() {
    if (closed || live || !everConnected || pageHidden()) return;
    waitingForPage = false;
    replaceConnection();
  }

  function onFocusIn(event) {
    screenHadFocus = Boolean(current?._canvas) && event.target === current._canvas;
  }

  function close() {
    if (closed) return;
    closed = true;
    clearRetry();
    clearTimeout(attemptTimer);
    clearTimeout(releaseTimer);
    documentTarget?.removeEventListener?.("focusin", onFocusIn);
    releasePicture();
    documentTarget?.removeEventListener?.("visibilitychange", onVisibility);
    windowTarget?.removeEventListener?.("online", onOnline);
    current?.disconnect?.();
  }

  const own = {
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    dispatchEvent: events.dispatchEvent.bind(events),
    disconnect: close,
  };

  documentTarget?.addEventListener?.("visibilitychange", onVisibility);
  documentTarget?.addEventListener?.("focusin", onFocusIn);
  windowTarget?.addEventListener?.("online", onOnline);
  open();

  return new Proxy(own, {
    get(self, name) {
      if (name in self) return self[name];
      const value = current?.[name];
      // Looked up at each call, so a kept reference always reaches the live connection.
      return typeof value === "function" ? (...args) => current[name](...args) : value;
    },
    set(_self, name, value) {
      settings.set(name, value);
      if (current) current[name] = value;
      return true;
    },
  });
}

/**
 * The app's top bar on a phone holds Exit control and More, and tells this page how much of the
 * bar's row they take. The page then fills the rest of the row with the screen's own buttons and
 * starts the screen below the bar. In landscape the bar is a rail on the right instead, and the
 * screen's buttons go in a column under the app's. Only the frame's parent can set it. The page
 * says it can lay itself out this way, and the app draws its bar only after hearing so; an app
 * without the bar never sends it, so the page keeps its bottom dock. Zoom in and out are rows in
 * the app's More, which asks this page to zoom (`onZoom`) and is told when it cannot
 * (`setZoomable`). The screen's buttons that the row or the column has no room for are rows in
 * More too: the page tells the app which, which of them are on (`setPressed`) and how many columns
 * the rail has, and the app asks for their action (`onAction`). While the app's More is open, its
 * rows stay: opening it takes the phone keyboard down, which would give the buttons room again.
 *
 * With a mouse the app's controls are a dark column on the right (`desktop`), the rail's layout
 * with Hide controls at its foot (`bottom`). Its More has no zoom rows, so zoom in and out are in
 * the column. Hidden, the column takes no room and the page shows none of its buttons (`hidden`).
 * `buttons` are the page's own buttons in the bar, without zoom.
 */
export function attachHostBar(
  root,
  {
    windowTarget = globalThis.window,
    parentTarget = windowTarget?.parent,
    buttons = HOST_BAR_BUTTONS,
    onZoom,
    onAction,
  } = {},
) {
  if (!root || !windowTarget || !parentTarget || parentTarget === windowTarget) {
    return { setZoomable() {}, setPressed() {}, detach() {} };
  }
  // The page's buttons wait out of sight until the app says where they go, so its own box on
  // the right never shows for a moment before the app's bar or column. An app that never says,
  // from before the bar, gets the box after a short wait. Only their look waits: the screen
  // takes every key and pointer from the start.
  root.setAttribute("data-host-bar-pending", "");
  let waitTimer = setTimeout(settle, HOST_BAR_WAIT_MS);
  function settle() {
    clearTimeout(waitTimer);
    waitTimer = null;
    root.removeAttribute("data-host-bar-pending");
  }
  const px = (value) => `${value}px`;
  const size = (value) => (Number.isFinite(value) ? Math.max(0, value) : 0);
  const finite = (value) => (Number.isFinite(value) ? value : 0);
  let bar = null;
  let zoomable = null;
  let moved = [];
  let pressed = [];
  let columns = 1;
  let moreOpen = false;
  let reported = null;

  const tell = (message) => {
    try {
      parentTarget.postMessage(message, "*");
    } catch {
      // A parent that has gone needs no answer.
    }
  };

  const mark = (name, on) => {
    if (on) root.setAttribute(name, "");
    else root.removeAttribute(name);
  };

  // Only the moved buttons' state matters to the app, and it hears only of a change. The columns
  // keep its notices beside the whole rail.
  function reportMoved() {
    const next = {
      buttons: moved,
      pressed: pressed.filter((name) => moved.includes(name)),
      columns,
    };
    const key = JSON.stringify(next);
    if (key === reported) return;
    reported = key;
    tell({ rakazoHostBarMoved: next });
  }

  // The buttons in the bar, and the ones that can move into the app's More, in the order they go.
  function barButtons() {
    if (!bar?.desktop) {
      return { shown: buttons, movable: HOST_BAR_MOVABLE.filter((name) => buttons.includes(name)) };
    }
    const shown = [...buttons, "zoom-in", "zoom-out"];
    return { shown, movable: COLUMN_MOVABLE.filter((name) => shown.includes(name)) };
  }

  // The row between Exit control and More, or the rail's column under them, may have no room for
  // every button. The ones a finger needs least move into the app's More, one at a time: Scroll
  // settings, then Help, Fit and Touch mode. The keyboard and Keys always stay. Only when even
  // they do not fit under the app's controls, as with the phone keyboard up, does the rail grow a
  // column to its left for them. While the app's More is open, more buttons can go into it but none
  // come back out, so its rows do not move under a finger. The column with a mouse keeps only the
  // phone keyboard, and moves the rest from its foot up.
  function fitBar() {
    const { shown, movable } = barButtons();
    const kept = shown.length - movable.length;
    let fit = shown.length;
    columns = 1;
    if (bar?.side === "right" && !bar.hidden) {
      const height = finite(windowTarget.visualViewport?.height ?? windowTarget.innerHeight);
      fit = railHolds(height - bar.top - bar.bottom - 2);
      if (fit < kept) {
        columns += Math.ceil((kept - fit) / Math.max(1, railHolds(height - bar.bottom - 6)));
      }
    } else if (bar?.side === "top") {
      const room = finite(windowTarget.innerWidth) - bar.left - bar.right - 4;
      fit = Math.floor(room / HOST_BAR_BUTTON_PX);
    }
    let count = Math.min(movable.length, Math.max(0, shown.length - fit));
    if (moreOpen) count = Math.min(movable.length, Math.max(count, moved.length));
    moved = bar && !bar.hidden ? movable.slice(0, count) : [];
    if (moved.length) root.setAttribute("data-host-bar-moved", moved.join(" "));
    else root.removeAttribute("data-host-bar-moved");
    root.style.setProperty("--host-bar-columns", String(columns));
    reportMoved();
  }

  // A bar along the top, or in landscape a rail along the right: its width, and how far down the
  // app's own controls reach and up from the foot. Every size is set either way, so the page's
  // rules hold for both. A hidden column takes no room at all.
  function readBar(next) {
    const flat = { left: 0, right: 0, height: 0, width: 0, top: 0, bottom: 0 };
    if (next.side === "right") {
      const desktop = next.desktop === true;
      if (next.hidden === true) return { ...flat, side: "right", desktop, hidden: true };
      const { width, top, bottom } = next;
      if (!(Number.isFinite(width) && width > 0)) return null;
      return {
        ...flat,
        side: "right",
        width,
        top: size(top),
        bottom: size(bottom),
        desktop,
        hidden: false,
      };
    }
    if (!(Number.isFinite(next.height) && next.height > 0)) return null;
    const { left, right, height } = next;
    return {
      ...flat,
      side: "top",
      left: size(left),
      right: size(right),
      height,
      desktop: false,
      hidden: false,
    };
  }

  const onMessage = (event) => {
    if (event.source !== parentTarget) return;
    const zoom = event.data?.rakazoHostBarZoom;
    if (zoom === "in" || zoom === "out") {
      onZoom?.(zoom);
      return;
    }
    // Only a button that is in More now: one still in the bar is pressed there.
    const action = event.data?.rakazoHostBarAction;
    if (action !== undefined) {
      if (moved.includes(action)) onAction?.(action);
      return;
    }
    const open = event.data?.rakazoHostBarMoreOpen;
    if (typeof open === "boolean") {
      moreOpen = open;
      if (!open) fitBar();
      return;
    }
    const next = event.data?.rakazoHostBar;
    if (!next || typeof next !== "object") return;
    bar = readBar(next);
    if (bar) {
      for (const name of ["left", "right", "height", "width", "top", "bottom"]) {
        root.style.setProperty(`--host-bar-${name}`, px(bar[name]));
      }
      root.setAttribute("data-host-bar", bar.side);
    } else {
      root.removeAttribute("data-host-bar");
    }
    mark("data-host-bar-desktop", bar?.desktop);
    mark("data-host-bar-hidden", bar?.hidden);
    fitBar();
    settle();
  };
  windowTarget.addEventListener("message", onMessage);
  windowTarget.addEventListener("resize", fitBar);
  windowTarget.visualViewport?.addEventListener?.("resize", fitBar);
  // The column with a mouse is said apart: a page from before it says only that it supports the
  // bar, from its touch path, and lays itself out only for a phone's bar and rail. The app reads
  // `rakazoHostBarSupported` as before, so an older app still gets the phone's bar.
  tell({ rakazoHostBarSupported: true, rakazoHostBarDesktop: true });
  // A touchscreen laptop's browser can take itself for a phone, and the app then lays out for a
  // finger. The first mouse or touchpad move with no button held over the screen, or the end of its
  // first press, tells the app, once. A press is never watched: the app's new layout refits the
  // screen, and a press still held would end somewhere else on the computer, as a drag. It is only
  // watched, in the capture phase ahead of noVNC's own handlers, and never handled, so every
  // pointer goes on as it was.
  function onPointer(event) {
    if (event?.pointerType !== "mouse") return;
    if (event.type === "pointermove" && event.buttons !== 0) return;
    stopWatchingPointer();
    tell({ rakazoPointerMouse: true });
  }
  function stopWatchingPointer() {
    for (const type of POINTER_TYPES) {
      windowTarget.removeEventListener(type, onPointer, POINTER_WATCH);
    }
  }
  for (const type of POINTER_TYPES) windowTarget.addEventListener(type, onPointer, POINTER_WATCH);
  return {
    setZoomable(next) {
      if (next === zoomable) return;
      zoomable = next;
      tell({ rakazoHostBarZoomable: next });
    },
    /** Which of the screen's buttons are on: an open panel's, or Touch mode's with the trackpad. */
    setPressed(next) {
      pressed = [...next];
      reportMoved();
    },
    detach() {
      settle();
      windowTarget.removeEventListener("message", onMessage);
      windowTarget.removeEventListener("resize", fitBar);
      windowTarget.visualViewport?.removeEventListener?.("resize", fitBar);
      stopWatchingPointer();
    },
  };
}

/** The pointers that say a mouse or touchpad is in use, watched without being handled. */
const POINTER_TYPES = ["pointermove", "pointerup"];
const POINTER_WATCH = { capture: true, passive: true };

/** The screen's buttons in a phone's bar: keyboard, Keys, Scroll settings, Touch, Fit and Help. */
const HOST_BAR_BUTTONS = ["keyboard", "keys", "scroll", "touch", "fit", "help"];
/** The ones that move into the app's More when there is no room, in the order they go. */
const HOST_BAR_MOVABLE = ["scroll", "help", "fit", "touch"];
/**
 * The same for the column with a mouse, which has zoom in and out too. They go from the column's
 * foot up: Zoom in, Fit, Zoom out and Keys come first in it, then a touchscreen's own buttons.
 */
const COLUMN_MOVABLE = ["help", "touch", "scroll", "keys", "zoom-out", "fit", "zoom-in"];
/** How long the page's buttons wait for the app to say where they go, from an app before the bar. */
const HOST_BAR_WAIT_MS = 1500;
/** One button of the screen's row in the app's bar, with its gap, in CSS px. */
const HOST_BAR_BUTTON_PX = 30;

/** How many of the rail's buttons, 36 px on a 44 px pitch, fit in `room` px: the last needs no gap. */
const railHolds = (room) => Math.max(0, Math.floor((room + 8) / 44));

/**
 * Tells the app this view's zoom and position, and takes them back when the app asks, so they
 * survive a page Android threw away. Only the frame's parent can restore a view.
 */
export function attachViewMemory(
  view,
  { windowTarget = globalThis.window, parentTarget = windowTarget?.parent } = {},
) {
  if (!windowTarget || !parentTarget || parentTarget === windowTarget) {
    return { changed() {}, detach() {} };
  }
  let timer = null;
  const report = () => {
    timer = null;
    try {
      parentTarget.postMessage({ rakazoScreenView: view.snapshot() }, "*");
    } catch {
      // A parent that has gone needs no report.
    }
  };
  const onMessage = (event) => {
    if (event.source !== parentTarget) return;
    const saved = event.data?.rakazoScreenViewRestore;
    if (saved) view.restore(saved);
  };
  windowTarget.addEventListener("message", onMessage);
  return {
    changed() {
      timer ??= setTimeout(report, VIEW_REPORT_MS);
    },
    detach() {
      clearTimeout(timer);
      windowTarget.removeEventListener("message", onMessage);
    },
  };
}
