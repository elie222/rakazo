// The collapsible control dock. Its buttons live in the embed page, because the keyboard and
// trackpad modules attach to them. This module decides which ones show and runs the rest.

import { REMOTE_MODIFIERS } from "./remote-keys.js";

const ZOOM_STEP = 1.5;
const ZOOM_CONTROLS = ["zoom-out", "fit", "zoom-in"];
const COMPACT_ATTRIBUTE = "data-keys-compact";
const HELD_ATTRIBUTE = "data-modifiers-held";
// Super is the key a PC keyboard prints Win on.
const MODIFIER_LABELS = { Control: "Ctrl", Alt: "Alt", Shift: "Shift", Super: "Win" };
// Controls that move the dock under a finger, so a fast second tap could reach the desktop.
const LAYOUT_ACTIONS = new Set(["keys", "help", "scroll", "close", "hide", "show"]);
// Controls the app's More can hold when its bar has no room for them. Keys and zoom move only
// from the column the app has with a mouse.
const MOVABLE_CONTROLS = new Set(["scroll", "help", "fit", "touch", "keys", "zoom-in", "zoom-out"]);

export function attachRemoteDock({
  root,
  view,
  trackpad = null,
  keys = null,
  touch = false,
  nativeKeys = false,
  onZoomableChange = null,
  onPressedChange = null,
}) {
  if (!root) return { detach() {}, zoom() {}, press() {} };

  const part = (name) => root.querySelector(`[data-dock="${name}"]`);
  const bar = part("bar");
  const handle = part("show");
  const panels = {
    keys: part("keys-panel"),
    help: part("help-panel"),
    scroll: part("scroll-panel"),
  };
  const openers = { keys: part("keys"), help: part("help"), scroll: part("scroll") };
  const zoomControls = ZOOM_CONTROLS.map(part);
  const heldLabels = [
    [openers.keys, openers.keys.getAttribute("aria-label")],
    [handle, handle.getAttribute("aria-label")],
  ];
  let openPanel = null;
  let compact = false;
  let dockWidth = root.clientWidth;
  let detached = false;

  function showPanel(next) {
    if (openPanel === "keys" && next !== "keys") {
      // A key hidden mid-press never gets its lift, so its repeat has to stop here.
      keys?.stopRepeat();
    }
    openPanel = next;
    for (const name of Object.keys(panels)) {
      panels[name].hidden = name !== next;
      openers[name].setAttribute("aria-expanded", String(name === next));
    }
    fitKeys();
    reportPressed();
  }

  // For the app's More, which shows these when it holds their buttons.
  function reportPressed() {
    const pressed = ["keys", "scroll", "help"].filter((name) => name === openPanel);
    if (trackpad?.isEnabled()) pressed.push("touch");
    onPressedChange?.(pressed);
  }

  const dockFits = () => {
    const top = root.getBoundingClientRect().top;
    const inside = [bar, panels.keys].every((item) => item.getBoundingClientRect().top >= top);
    // The panel shrinks to stay inside its limit, so having to scroll means it did not fit.
    return inside && !(panels.keys.scrollHeight > panels.keys.clientHeight);
  };

  // Whole panel when it fits. Otherwise the bar steps aside and the panel, held by its CSS to the
  // share of the visible height the view counts as covered, scrolls inside itself.
  function fitKeys() {
    const wasCompact = compact;
    root.removeAttribute(COMPACT_ATTRIBUTE);
    compact = openPanel === "keys" && !dockFits();
    if (compact) root.setAttribute(COMPACT_ATTRIBUTE, "");
    // The layout just moved the key under any held finger.
    if (compact !== wasCompact) keys?.stopRepeat();
    reportCoveredSpace();
  }

  /** The open panel floats over the desktop, so the view must let its rows pan above it. */
  function reportCoveredSpace() {
    if (openPanel !== "keys") {
      view.setCoveredBottom(0);
      return;
    }
    const bottom = root.getBoundingClientRect().bottom;
    view.setCoveredBottom(Math.max(0, bottom - panels.keys.getBoundingClientRect().top));
  }

  function setCollapsed(collapsed) {
    if (collapsed) showPanel(null);
    bar.hidden = collapsed;
    handle.hidden = !collapsed;
  }

  // Direct touch sends fingers to the remote computer, so the view cannot move. A mouse that took
  // over from the trackpad can still zoom and edge-pan.
  const zoomLocked = () => Boolean(trackpad) && trackpad.isDirectTouch();
  function syncZoomControls() {
    const locked = zoomLocked();
    for (const control of zoomControls) control.disabled = locked;
    onZoomableChange?.(!locked);
  }

  function zoomBy(factor) {
    // With the trackpad off, its pointer is hidden and stale.
    const point = trackpad?.isEnabled() ? trackpad.pointerClient() : null;
    if (point) view.zoomAt(factor, point.x, point.y);
    else view.zoomAtCenter(factor);
  }

  function renderModifiers() {
    for (const name of REMOTE_MODIFIERS) {
      const key = panels.keys.querySelector(`[data-key="${name}"]`);
      if (!key) continue;
      key.setAttribute("aria-pressed", String(keys.modifierHeld(name)));
    }
    showHeldModifiers();
  }

  // A held modifier applies to every tap, so it stays visible with the panel closed or the dock
  // collapsed to its handle.
  function showHeldModifiers() {
    const held = REMOTE_MODIFIERS.filter((name) => keys.modifierHeld(name))
      .map((name) => MODIFIER_LABELS[name])
      .join("+");
    for (const [control, label] of heldLabels) {
      if (held) control.setAttribute(HELD_ATTRIBUTE, held);
      else control.removeAttribute(HELD_ATTRIBUTE);
      control.setAttribute("aria-label", held ? `${label}, ${held} held` : label);
    }
  }

  const actions = {
    "zoom-in": () => zoomBy(ZOOM_STEP),
    "zoom-out": () => zoomBy(1 / ZOOM_STEP),
    fit: () => view.fit(),
    keys: () => showPanel(openPanel === "keys" ? null : "keys"),
    help: () => showPanel(openPanel === "help" ? null : "help"),
    scroll: () => showPanel(openPanel === "scroll" ? null : "scroll"),
    // A panel's own Close, for one that covers the screen.
    close: () => showPanel(null),
    hide: () => setCollapsed(true),
    show: () => setCollapsed(false),
  };

  function press(control) {
    const name = control?.getAttribute("data-dock");
    if (detached || !name || control.disabled || !Object.hasOwn(actions, name)) return;
    actions[name]();
    if (LAYOUT_ACTIONS.has(name)) trackpad?.suppressTaps();
  }

  const onClick = (event) => press(event.target?.closest?.("[data-dock]"));

  // A press on the dock must not move focus, or it would close the phone's keyboard.
  const keepFocus = (event) => event.preventDefault();
  // A long press on a key must not open a browser menu, which would also cancel its repeat.
  const noContextMenu = (event) => event.preventDefault();

  const shown = {
    keyboard: touch && !nativeKeys,
    // A mouse has the panel too, for keys a computer's own keyboard may not send.
    keys: touch || Boolean(keys),
    // Only fingers scroll, so a mouse has nothing to set.
    scroll: touch,
    touch,
    help: touch,
  };
  for (const [name, visible] of Object.entries(shown)) part(name).hidden = !visible;
  showPanel(null);
  setCollapsed(false);
  syncZoomControls();
  const stopTrackpad = trackpad?.subscribe(() => {
    syncZoomControls();
    reportPressed();
  });
  const stopKeys = keys?.subscribe(renderModifiers);
  if (keys) renderModifiers();
  root.addEventListener("click", onClick);
  root.addEventListener("mousedown", keepFocus);
  root.addEventListener("contextmenu", noContextMenu);
  // The phone keyboard resizes the dock, so the panel refits whenever it opens or closes.
  const onDockResize = () => {
    // A rotation moves every key out from under a held finger.
    if (root.clientWidth !== dockWidth) keys?.stopRepeat();
    dockWidth = root.clientWidth;
    fitKeys();
  };
  const resizeObserver =
    keys && typeof ResizeObserver !== "undefined" ? new ResizeObserver(onDockResize) : null;
  resizeObserver?.observe(root);
  // The app's top bar moves the controls into its row and the screen below it. The dock's own box
  // stays the same, so its observer never sees this: a bar coming or going refits Keys, and a bar
  // coming shows controls hidden while they were at the bottom, which the bar has no way to show.
  // The app's column hidden hides every button, so an open panel closes with them. So does the bar
  // going away, as when teaching starts: the screen then takes no clicks, so a panel left open
  // would cover it with no way to close.
  const page = root.ownerDocument?.documentElement;
  let hadHostBar = Boolean(page?.hasAttribute?.("data-host-bar"));
  const hostBarObserver =
    page && typeof MutationObserver !== "undefined"
      ? new MutationObserver(() => {
          if (detached) return;
          const hasHostBar = page.hasAttribute("data-host-bar");
          const barLeft = hadHostBar && !hasHostBar;
          hadHostBar = hasHostBar;
          if (hasHostBar) setCollapsed(false);
          if (openPanel && (barLeft || page.hasAttribute("data-host-bar-hidden"))) showPanel(null);
          else fitKeys();
        })
      : null;
  hostBarObserver?.observe(page, {
    attributes: true,
    attributeFilter: ["data-host-bar", "data-host-bar-moved", "data-host-bar-hidden"],
  });
  root.hidden = false;

  return {
    detach() {
      if (detached) return;
      showPanel(null);
      detached = true;
      resizeObserver?.disconnect();
      hostBarObserver?.disconnect();
      stopTrackpad?.();
      stopKeys?.();
      root.removeEventListener("click", onClick);
      root.removeEventListener("mousedown", keepFocus);
      root.removeEventListener("contextmenu", noContextMenu);
      root.hidden = true;
    },
    /** Zoom from outside the dock, such as the app's More, under the same rules as its buttons. */
    zoom(direction) {
      if (detached || zoomLocked()) return;
      zoomBy(direction === "in" ? ZOOM_STEP : 1 / ZOOM_STEP);
    },
    /** Does what the button does, for the app's More holding one the bar has no room for. */
    press(name) {
      if (detached || !MOVABLE_CONTROLS.has(name)) return;
      if (name === "touch") trackpad?.setEnabled(!trackpad.isEnabled());
      else press(part(name));
    },
  };
}
