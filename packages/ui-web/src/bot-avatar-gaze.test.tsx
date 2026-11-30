// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BotAvatar } from "./bot-avatar.js";

const part = (svg: SVGSVGElement, name: "head" | "eyes") =>
  svg.querySelector<SVGElement>(`[data-avatar-gaze="${name}"]`)!.style.transform;
let media: Record<string, boolean>;
let frames: FrameRequestCallback[];
let container: HTMLElement;
let root: Root;

beforeEach(() => {
  media = { "(hover: hover) and (pointer: fine)": true };
  frames = [];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", (query: string) => ({
    get matches() {
      return media[query] ?? false;
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal("cancelAnimationFrame", () => {
    frames = [];
  });
  // Every avatar sits in a 36 px box at the top left; jsdom lays nothing out.
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 36, 36));
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function render(node: ReactNode) {
  act(() => root.render(node));
  return [...container.querySelectorAll("svg")];
}

function movePointer(x: number, y: number, pointerType = "mouse") {
  const event = new MouseEvent("pointermove", { clientX: x, clientY: y, bubbles: true });
  Object.defineProperty(event, "pointerType", { value: pointerType });
  document.body.dispatchEvent(event);
  for (const frame of frames.splice(0)) frame(0);
}

const turned = (svg: SVGSVGElement) => part(svg, "eyes") !== "" || part(svg, "head") !== "";

const everySet = (
  <>
    <BotAvatar color="#14B8A6" identity="bot-a" />
    <BotAvatar color="#8B5CF6::shape_2" identity="bot-b" />
    <BotAvatar color="#F97316" identity="bot-c" avatarSet="rakazo" activity="idle" />
  </>
);

it("turns every avatar set toward a nearby pointer and back when it moves away", () => {
  const avatars = render(everySet);
  expect(avatars).toHaveLength(3);
  expect(avatars.some(turned)).toBe(false);
  movePointer(120, 18);
  for (const svg of avatars) {
    expect(part(svg, "eyes")).toMatch(/^translate\(\d/);
    expect(part(svg, "head")).toMatch(/^translate\(\d/);
  }
  movePointer(120, 400);
  expect(avatars.some(turned)).toBe(false);
});

it("faces front again when the pointer leaves the window", () => {
  const avatars = render(everySet);
  movePointer(120, 18);
  expect(avatars.every(turned)).toBe(true);
  document.documentElement.dispatchEvent(new MouseEvent("pointerleave"));
  expect(avatars.some(turned)).toBe(false);
});

it("stays still under reduced motion", () => {
  media["(prefers-reduced-motion: reduce)"] = true;
  const avatars = render(everySet);
  movePointer(120, 18);
  expect(avatars.some(turned)).toBe(false);
  expect(frames).toHaveLength(0);
});

it("stays still without a fine pointer, and for touch on a device that has one", () => {
  const avatars = render(everySet);
  movePointer(120, 18, "touch");
  expect(avatars.some(turned)).toBe(false);
  media["(hover: hover) and (pointer: fine)"] = false;
  movePointer(120, 18);
  expect(avatars.some(turned)).toBe(false);
});

it("leaves a working avatar to its own motion", () => {
  const [avatar] = render(<BotAvatar color="#14B8A6" identity="bot-a" />);
  movePointer(120, 18);
  expect(turned(avatar!)).toBe(true);
  // It faces front the moment it starts, with the pointer still at rest beside it.
  render(<BotAvatar color="#14B8A6" identity="bot-a" status="running" />);
  expect(turned(avatar!)).toBe(false);
  movePointer(121, 18);
  expect(turned(avatar!)).toBe(false);
});

it("keeps an avatar too small to read as a face still", () => {
  const avatars = render(
    <>
      <BotAvatar color="#14B8A6" identity="bot-a" size={18} />
      <BotAvatar color="#F97316" identity="bot-c" avatarSet="rakazo" activity="idle" size={18} />
    </>,
  );
  movePointer(120, 18);
  expect(avatars.some(turned)).toBe(false);
});

it("does not move an avatar that mounts or re-renders while the pointer rests", () => {
  const [first] = render(<BotAvatar color="#14B8A6" identity="bot-a" />);
  movePointer(120, 18);
  const before = part(first!, "eyes");
  const avatars = render(
    <>
      <BotAvatar color="#14B8A6" identity="bot-a" />
      <BotAvatar color="#8B5CF6::shape_2" identity="bot-b" />
    </>,
  );
  expect(frames).toHaveLength(0);
  expect(avatars[0]).toBe(first);
  expect(before).not.toBe("");
  expect(part(first!, "eyes")).toBe(before);
  expect(turned(avatars[1]!)).toBe(false);
});

it("shares one pointer listener and drops it with the last avatar", () => {
  const add = vi.spyOn(document, "addEventListener");
  const remove = vi.spyOn(document, "removeEventListener");
  const pointerMoves = (spy: typeof add | typeof remove) =>
    spy.mock.calls.filter(([type]) => type === "pointermove").length;
  render(everySet);
  expect(pointerMoves(add)).toBe(1);
  expect(pointerMoves(remove)).toBe(0);
  render(<BotAvatar color="#14B8A6" identity="bot-a" />);
  expect(pointerMoves(remove)).toBe(0);
  render(null);
  expect(pointerMoves(remove)).toBe(1);
  movePointer(120, 18);
  expect(frames).toHaveLength(0);
});
