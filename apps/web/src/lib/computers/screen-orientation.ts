const LANDSCAPE_QUERY = "(orientation: landscape)";

/** For useSyncExternalStore: calls `onChange` whenever the page or the screen turns. */
export function subscribeLandscape(onChange: () => void) {
  const media = window.matchMedia(LANDSCAPE_QUERY);
  const orientation = window.screen?.orientation;
  media.addEventListener("change", onChange);
  orientation?.addEventListener("change", onChange);
  return () => {
    media.removeEventListener("change", onChange);
    orientation?.removeEventListener("change", onChange);
  };
}

// A page wider than tall, on a screen turned sideways where the browser says which way it is.
// Some phone keyboards shrink the page in portrait until it is wider than tall, and that is not a
// turn.
export function readLandscape() {
  const type = window.screen?.orientation?.type;
  return window.matchMedia(LANDSCAPE_QUERY).matches && (!type || type.startsWith("landscape"));
}
