const bridge = window.rakazoPointOverlay;
const isMac = navigator.userAgent.includes("Mac OS X");
const DRAG_START = 6;
const LABEL_WORDS = 4;
const LABEL_CHARS = 36;
const CHIP_GAP = 7;

const $ = (id) => document.getElementById(id);
const pointer = $("pointer");
const badge = $("badge");
const highlight = $("highlight");
const chip = $("chip");
const region = $("region");
const marks = $("marks");
const notice = $("notice");

const HEX = /^#[0-9a-f]{6}$/i;
const light = matchMedia("(prefers-color-scheme: light)");
let pending = null;
let frameRequested = false;
let press = null;
let moved = false;
let held = false;

function theme() {
  document.documentElement.dataset.theme = light.matches ? "light" : "dark";
}
theme();
light.addEventListener("change", theme);

function place(element, rect) {
  element.style.left = `${rect.x}px`;
  element.style.top = `${rect.y}px`;
  element.style.width = `${rect.width}px`;
  element.style.height = `${rect.height}px`;
}

function shortLabel(text) {
  const words = text.trim().split(/\s+/);
  let short = words.slice(0, LABEL_WORDS).join(" ");
  if (short.length > LABEL_CHARS) short = short.slice(0, LABEL_CHARS).trimEnd();
  return short.length < text.trim().length ? `${short}…` : short;
}

function fill(element, { app, label, icon }) {
  const parts = [];
  if (icon) {
    const image = document.createElement("img");
    image.className = "chip-icon";
    image.alt = "";
    image.src = icon;
    parts.push(image);
  }
  if (app) {
    const name = document.createElement("span");
    name.className = "chip-app";
    name.textContent = app;
    parts.push(name);
  }
  if (label) {
    const rest = document.createElement("span");
    rest.className = "chip-label";
    rest.textContent = app ? shortLabel(label) : label;
    parts.push(rest);
  }
  element.classList.toggle("plain", !icon);
  element.replaceChildren(...parts);
}

function anchorChip(element, rect, below) {
  element.style.left = "0px";
  const height = element.offsetHeight;
  const width = element.offsetWidth;
  const above = rect.y - CHIP_GAP - height;
  const under = rect.y + rect.height + CHIP_GAP;
  const inside = Math.min(rect.y + CHIP_GAP, window.innerHeight - height - 4);
  const fits = under + height <= window.innerHeight - 4;
  const top = below && fits ? under : above >= 4 ? above : inside;
  const left = Math.max(4, Math.min(rect.x, window.innerWidth - width - 4));
  element.style.left = `${left}px`;
  element.style.top = `${top}px`;
}

function flush() {
  frameRequested = false;
  if (!pending) return;
  const { x, y } = pending;
  pending = null;
  void bridge.pointer(x, y);
}

function movePointer(x, y) {
  pointer.style.transform = `translate(${x}px, ${y}px)`;
}

window.addEventListener("mousemove", (event) => {
  if (held) return;
  moved = true;
  pointer.hidden = false;
  movePointer(event.clientX, event.clientY);
  if (press) {
    const width = Math.abs(event.clientX - press.x);
    const height = Math.abs(event.clientY - press.y);
    if (press.dragging || Math.max(width, height) >= DRAG_START) {
      press.dragging = true;
      region.hidden = false;
      place(region, {
        x: Math.min(event.clientX, press.x),
        y: Math.min(event.clientY, press.y),
        width,
        height,
      });
      return;
    }
  }
  pending = { x: event.clientX, y: event.clientY };
  if (!frameRequested) {
    frameRequested = true;
    requestAnimationFrame(flush);
  }
});

window.addEventListener("mousedown", (event) => {
  if (event.button !== 0) return;
  press = { x: event.clientX, y: event.clientY, dragging: false };
});

window.addEventListener("mouseup", (event) => {
  if (event.button !== 0 || !press) return;
  const add = isMac ? event.metaKey : event.ctrlKey;
  pending = null;
  const start = press;
  press = null;
  region.hidden = true;
  if (start.dragging) {
    const x = Math.min(event.clientX, start.x);
    const y = Math.min(event.clientY, start.y);
    void bridge.region(
      x,
      y,
      Math.abs(event.clientX - start.x),
      Math.abs(event.clientY - start.y),
      add,
    );
  } else {
    void bridge.pointer(event.clientX, event.clientY, add);
  }
});

document.addEventListener("mouseleave", () => {
  if (!held) pointer.hidden = true;
});

window.addEventListener("contextmenu", (event) => event.preventDefault());

window.addEventListener("keydown", (event) => {
  if (event.key === "Escape") void bridge.key("Escape");
  else if (event.key === "Tab") void bridge.key(event.shiftKey ? "ShiftTab" : "Tab");
  else if (event.key === "Enter") void bridge.key("Enter");
  else if ([...event.key].length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey)
    void bridge.key("Type", event.key);
  else return;
  event.preventDefault();
});

bridge.onFrame((frame) => {
  if (frame.idle) {
    moved = false;
    press = null;
    pending = null;
    region.hidden = true;
    pointer.hidden = true;
  }
  held = frame.held;
  if (held) pointer.hidden = !frame.cursor;
  if (frame.cursor && (!moved || held)) {
    pointer.hidden = false;
    movePointer(frame.cursor.x, frame.cursor.y);
  }
  const color = frame.bot && HEX.test(frame.bot.color) ? frame.bot.color : "";
  document.documentElement.style.setProperty("--bot", color || "var(--ring)");
  badge.textContent = frame.bot ? frame.bot.name : "";

  const hover = frame.hover;
  const marked = [];
  for (const pick of frame.picks) {
    const box = document.createElement("div");
    box.className = "mark";
    place(box, pick.rect);
    marked.push(box);
  }
  const chips = frame.picks.map((pick) => {
    const element = document.createElement("div");
    element.className = "chip";
    fill(element, pick);
    return element;
  });
  marks.replaceChildren(...marked, ...chips);
  for (const [index, element] of chips.entries())
    anchorChip(element, frame.picks[index].rect, frame.below);

  highlight.hidden = !hover?.rect;
  chip.hidden = !hover;
  if (hover) {
    if (hover.rect) {
      place(highlight, hover.rect);
      highlight.classList.toggle("refused", hover.kind === "refused");
    }
    if (hover.kind === "target") fill(chip, hover);
    else fill(chip, { label: hover.message });
    anchorChip(chip, hover.rect ?? { x: 16, y: 40, width: 0, height: 0 }, false);
  }

  notice.hidden = !frame.notice;
  notice.textContent = frame.notice ?? "";
});
