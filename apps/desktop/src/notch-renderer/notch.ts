import type { DesktopNotchEdge, DesktopNotchState, RakazoNotch } from "@rakazo/contracts";
import { drawAvatar } from "./avatar.js";
import type { NotchView } from "./shape.js";
import { contentTop, notchShape } from "./shape.js";

declare global {
  interface Window {
    rakazoNotch: RakazoNotch;
  }
}

type Row = DesktopNotchState["rows"][number];

/** How long the alert stays open, and how long the list waits to fold once the pointer leaves. */
const ALERT_MS = 4500;
const LEAVE_MS = 250;
/** The most Needs you cards the list stacks above its tiles, and the most tiles it shows. */
const MAX_CARDS = 2;
const MAX_TILES = 7;
/** Open views grow past the shape they leave; a smaller one folds with no overshoot. */
const GROW = "cubic-bezier(0.3, 1.3, 0.5, 1)";
const SHRINK = "cubic-bezier(0.4, 0, 0.2, 1)";
const SIZE_OF: Record<NotchView, number> = { compact: 0, alert: 1, list: 2 };

const island = document.getElementById("island") as HTMLElement;
const clip = document.getElementById("clip") as HTMLElement;

let edge: DesktopNotchEdge = { kind: "plain" };
let state: DesktopNotchState | null = null;
let view: NotchView | null = null;
let content: HTMLElement | null = null;
let hovered = false;
let alerting: string | null = null;
let alertTimer: ReturnType<typeof setTimeout> | undefined;
let leaveTimer: ReturnType<typeof setTimeout> | undefined;
let pointerInside = false;

function make(tag: string, className?: string, text?: string) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

// Avatars keep their element from one state to the next, so a new state does not restart their
// motion. Each is drawn for one place: the same bot in two rows gets two.
const drawn = new Map<string, Element>();
let used = new Set<string>();

function avatar(row: Row, size: number, motion: boolean, member?: number) {
  const lead = member === undefined ? row.avatar : row.members?.[member];
  const group = member === undefined ? row.members : undefined;
  if (!lead) return make("span");
  let key = JSON.stringify([lead, group, size, motion]);
  while (used.has(key)) key += "+";
  used.add(key);
  let element = drawn.get(key);
  if (!element) {
    element = drawAvatar(lead, group, { size, motion });
    drawn.set(key, element);
  }
  return element;
}

/** "2m": the time since, as the app's language writes a short duration. */
function elapsed(since: string, locale: string | undefined) {
  const minutes = Math.max(1, Math.floor((Date.now() - Date.parse(since)) / 60_000));
  const [value, unit] =
    minutes < 60
      ? [minutes, "minute"]
      : minutes < 1440
        ? [Math.floor(minutes / 60), "hour"]
        : [Math.floor(minutes / 1440), "day"];
  try {
    return new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "narrow" }).format(
      value,
    );
  } catch {
    return `${value}`;
  }
}

/** The line under a name: what it was asked, else where it is. */
const detail = (row: Row) => row.prompt ?? row.spaceName ?? "";

function compactView(current: DesktopNotchState, height: number) {
  const root = make("div", "view-compact");
  const stack = make("div", "stack");
  // Only the first avatar moves: the compact Notch must not distract or cost CPU.
  const size = Math.min(24, height - 6);
  // Two avatars and "+N" fit beside a physical notch; a third would slide under it.
  for (const [index, row] of current.rows.slice(0, 2).entries())
    stack.append(avatar(row, size, index === 0));
  const rest = current.count - Math.min(2, current.rows.length);
  if (rest > 0) stack.append(make("span", "plus", `+${rest}`));
  const count = make("div", "count");
  if (current.waiting > 0) count.append(make("span", "dot"));
  count.append(String(current.count));
  root.append(stack, count);
  return root;
}

function open(row: Row) {
  void window.rakazoNotch.open({ spaceId: row.spaceId, chatKey: row.chatKey });
}

function needsYou(row: Row) {
  const title = make("div", "title", row.title);
  title.append(make("span", "tag", row.line));
  const text = make("div");
  text.append(title, make("div", "line", detail(row)));
  const card = make("div", "need");
  card.onclick = () => open(row);
  card.append(avatar(row, 44, true), text, make("span", "dot"));
  return card;
}

function tile(row: Row, locale: string | undefined) {
  const element = make("div", "tile");
  element.dataset.status = row.status;
  element.onclick = () => open(row);
  // Time at work in the open Space, the Space's name for the others.
  const sub = make("span", "space", row.spaceName ?? "");
  if (row.spaceName === undefined && row.since) {
    sub.textContent = elapsed(row.since, locale);
    sub.dataset.since = row.since;
  }
  if (row.status === "working") sub.classList.add("shimmer");
  element.append(avatar(row, 40, true), make("span", "title", row.title), sub);
  return element;
}

function listView(current: DesktopNotchState) {
  const root = make("div", "view-list");
  const cards = current.rows.filter((row) => row.status === "waiting").slice(0, MAX_CARDS);
  for (const row of cards) root.append(needsYou(row));
  const rest = current.rows.filter((row) => !cards.includes(row));
  const shown = rest.slice(0, MAX_TILES);
  const grid = make("div", "grid");
  for (const row of shown) grid.append(tile(row, current.locale));
  const more = rest.length - shown.length + (current.more ?? 0);
  if (more > 0) grid.append(make("div", "tile tile-more", `+${more}`));
  if (grid.childElementCount > 0) root.append(grid);
  return root;
}

function alertView(row: Row) {
  const root = make("div", "view-alert");
  const title = make("div", "title", row.title);
  title.append(make("span", "tag", row.line));
  const text = make("div");
  text.append(title, make("div", "line", row.prompt ?? ""));
  if (row.spaceName) text.append(make("div", "space", row.spaceName));
  root.append(avatar(row, 48, true), text);
  return root;
}

function render() {
  if (state === null) {
    island.hidden = true;
    view = null;
    content = null;
    clip.replaceChildren();
    drawn.clear();
    return;
  }
  const alertRow =
    alerting === null
      ? undefined
      : state.rows.find((row) => row.chatKey === alerting && row.status === "waiting");
  // The chat no longer needs the user (answered, or gone): its alert ends early.
  if (alerting !== null && !alertRow) {
    alerting = null;
    clearTimeout(alertTimer);
  }
  const next: NotchView = hovered ? "list" : alertRow ? "alert" : "compact";
  const shape = notchShape(edge, next);
  used = new Set();
  const body =
    next === "list"
      ? listView(state)
      : next === "alert" && alertRow
        ? alertView(alertRow)
        : compactView(state, shape.height ?? 30);
  if (view !== next || content === null) {
    // A new view fades in over the shape that is growing or folding to fit it.
    const grows = view === null || SIZE_OF[next] > SIZE_OF[view];
    island.style.setProperty("--island-ease", grows ? GROW : SHRINK);
    content = make("div", "island-content");
    clip.replaceChildren(content);
    view = next;
  }
  content.classList.add(...body.classList);
  content.replaceChildren(...body.childNodes);
  for (const [key] of drawn) if (!used.has(key)) drawn.delete(key);
  island.style.setProperty("--w", `${shape.width}px`);
  island.style.setProperty("--ears", `${shape.ears}px`);
  island.style.setProperty("--bottom", `${shape.bottom}px`);
  island.style.setProperty("--top", `${contentTop(edge)}px`);
  island.dataset.open = String(next !== "compact");
  island.hidden = false;
  // The open views are as tall as what they hold.
  island.style.setProperty("--h", `${shape.height ?? content.offsetHeight}px`);
}

/** The shape alone takes the pointer, so main lets clicks through everywhere else. */
function pointer(inside: boolean) {
  if (inside === pointerInside) return;
  pointerInside = inside;
  void window.rakazoNotch.pointer(inside);
  clearTimeout(leaveTimer);
  if (inside && !hovered) {
    hovered = true;
    render();
  } else if (!inside && hovered) {
    leaveTimer = setTimeout(() => {
      hovered = false;
      render();
    }, LEAVE_MS);
  }
}

document.addEventListener("mousemove", (event) => {
  pointer(event.target instanceof Element && event.target.closest("#island") !== null);
});
document.documentElement.addEventListener("mouseleave", () => pointer(false));

window.rakazoNotch.onEdge((next) => {
  edge = next;
  render();
});

window.rakazoNotch.onState((next) => {
  state = next;
  if (next === null) {
    hovered = false;
    alerting = null;
  } else if (next.alert && next.alert !== alerting) {
    // A chat that just began to need the user opens the Notch for a few seconds.
    alerting = next.alert;
    clearTimeout(alertTimer);
    alertTimer = setTimeout(() => {
      alerting = null;
      render();
    }, ALERT_MS);
  }
  render();
});

// The time at work is written to the minute.
setInterval(() => {
  for (const element of island.querySelectorAll<HTMLElement>("[data-since]")) {
    element.textContent = elapsed(element.dataset.since ?? "", state?.locale);
  }
}, 60_000);
