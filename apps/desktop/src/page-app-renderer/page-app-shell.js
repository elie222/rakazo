// The shell of an installed page app: shows the page's sandboxed frame and passes on what the
// page asks for. The main process checks every message and holds everything the page reaches.
const bridge = window.rakazoPageApp;
const frame = document.getElementById("page");
const notice = document.getElementById("notice");
const exitHint = document.getElementById("exit-hint");
const RELAYED = new Set([
  "rakazo-page:state",
  "rakazo-page:open-link",
  "rakazo-page:copy",
  "rakazo-page:ask",
  "rakazo-page:source-fetch",
  "rakazo-page:list",
  "rakazo-page:notify",
]);
// As in the web viewer: the guard placed first in the page reports each trusted click or key with
// a key only it knows, and a click in the frame also activates this shell, which the page cannot
// fake. A message right after one carries it, so the app acts once per click or key.
const GESTURE_WINDOW_MS = 1000;
let gestureKey = "";
let gesture = 0;
let gestureAt = 0;
// A drag can outlast the browser's own activation, so a real drop counts without it.
let dropped = false;
const EXIT_HINT_MS = 5000;
let exitText = "";
let exitHintTimer;

function show(screen) {
  if (!screen) return;
  if (typeof screen.lang === "string") document.documentElement.lang = screen.lang;
  if (typeof screen.frame === "string") {
    if (typeof screen.title === "string") frame.title = screen.title;
    if (typeof screen.exitHint === "string") exitText = screen.exitHint;
    if (typeof screen.gestureKey === "string" && screen.gestureKey !== gestureKey) {
      gestureKey = screen.gestureKey;
      gesture = 0;
    }
    notice.hidden = true;
    frame.hidden = false;
    if (frame.getAttribute("src") !== screen.frame) frame.setAttribute("src", screen.frame);
  } else if (typeof screen.message === "string") {
    frame.hidden = true;
    frame.removeAttribute("src");
    notice.textContent = screen.message;
    notice.hidden = false;
  }
}

bridge.onScreen(show);
// A reading the app made on the server's signal goes to the frame it was asked for, if it is
// still the one shown.
bridge.onSource((shown, message) => {
  if (frame.getAttribute("src") === shown) frame.contentWindow?.postMessage(message, "*");
});
bridge.ready().then(show);

function hideExitHint() {
  clearTimeout(exitHintTimer);
  exitHint.hidePopover();
  exitHint.textContent = "";
}

// Electron does not say how to leave fullscreen, as a browser does. A popover opened after it
// started is drawn above the page, in this shell, which the page cannot reach.
document.addEventListener("fullscreenchange", () => {
  hideExitHint();
  if (!document.fullscreenElement) return;
  exitHint.showPopover();
  exitHint.textContent = exitText;
  exitHintTimer = setTimeout(hideExitHint, EXIT_HINT_MS);
});

window.addEventListener("message", async (event) => {
  if (event.source !== frame.contentWindow) return;
  const data = event.data;
  if (!data || typeof data !== "object") return;
  const active = navigator.userActivation ? navigator.userActivation.isActive : false;
  if (data.type === "rakazo-page:gesture") {
    if (gestureKey && data.key === gestureKey && (active || data.drop === true)) {
      dropped = data.drop === true;
      gesture += 1;
      gestureAt = Date.now();
    }
    return;
  }
  if (!RELAYED.has(data.type)) return;
  const fresh =
    (active || dropped) && gesture > 0 && Date.now() - gestureAt <= GESTURE_WINDOW_MS
      ? `${gestureKey}:${gesture}`
      : null;
  // The link opens in the browser, which a page filling the screen would cover.
  if (fresh && data.type === "rakazo-page:open-link" && document.fullscreenElement)
    void document.exitFullscreen();
  const shown = frame.getAttribute("src");
  const reply = await bridge.message({ ...data, gesture: fresh }, shown);
  // A reply for a page that has since been replaced is dropped.
  if (reply && frame.getAttribute("src") === shown) frame.contentWindow?.postMessage(reply, "*");
});
