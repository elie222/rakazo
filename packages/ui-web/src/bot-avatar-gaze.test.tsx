// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act, useLayoutEffect } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BotAvatar } from "./bot-avatar.js";

const part = (svg: SVGSVGElement, name: "head" | "eyes") =>
  svg.querySelector<SVGElement>(`[data-avatar-gaze="${name}"]`)!.style.transform;
let media: Record<string, boolean>;
let changes: Set<() => void>;
let box: DOMRect;
let frames: FrameRequestCallback[];
let container: HTMLElement;
let root: Root;

beforeEach(() => {
  media = { "(hover: hover) and (pointer: fine)": true };
  frames = [];
  changes = new Set();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", (query: string) => ({
    get matches() {
      return media[query] ?? false;
    },
    addEventListener: (_: string, listener: () => void) => changes.add(listener),
    removeEventListener: (_: string, listener: () => void) => changes.delete(listener),
  }));
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal("cancelAnimationFrame", () => {
    frames = [];
  });
  // Every avatar sits in a 36 px box at the top left; jsdom lays nothing out.
  box = new DOMRect(0, 0, 36, 36);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(() => box);
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  // The frames that hand the easing back outlive the last avatar.
  while (frames.length > 0) flush();
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function flush() {
  for (const frame of frames.splice(0)) frame(0);
}

function render(node: ReactNode) {
  act(() => root.render(node));
  return [...container.querySelectorAll("svg")];
}

function movePointer(x: number, y: number, pointerType = "mouse") {
  const event = new MouseEvent("pointermove", { clientX: x, clientY: y, bubbles: true });
  Object.defineProperty(event, "pointerType", { value: pointerType });
  document.body.dispatchEvent(event);
  flush();
}

const turned = (svg: SVGSVGElement) => part(svg, "eyes") !== "" || part(svg, "head") !== "";

const everySet = (
  <>
    <BotAvatar color="#14B8A6" identity="bot-a" />
    <BotAvatar color="#8B5CF6::shape_2" identity="bot-b" />
    <BotAvatar color="#F97316" identity="bot-c" avatarSet="rakazo" activity="idle" />
  </>
);

const eachSet = [
  <BotAvatar key="a" color="#14B8A6" identity="bot-a" />,
  <BotAvatar key="b" color="#8B5CF6::shape_2" identity="bot-b" />,
  <BotAvatar key="c" color="#F97316" identity="bot-c" avatarSet="rakazo" activity="idle" />,
];

it.each(eachSet.map((node, index) => [index, node] as const))(
  "turns avatar set %i toward a nearby pointer and back when it moves away",
  (_, node) => {
    const [svg] = render(node);
    expect(turned(svg!)).toBe(false);
    movePointer(120, 18);
    expect(part(svg!, "eyes")).toMatch(/^translate\(\d/);
    expect(part(svg!, "head")).toMatch(/^translate\(\d/);
    movePointer(120, 400);
    expect(turned(svg!)).toBe(false);
  },
);

it("faces front again when the pointer leaves the window", () => {
  const [svg] = render(eachSet[0]);
  movePointer(120, 18);
  expect(turned(svg!)).toBe(true);
  document.documentElement.dispatchEvent(new MouseEvent("pointerleave"));
  expect(turned(svg!)).toBe(false);
});

it.each(["iframe", "object", "embed"])(
  "faces front when the pointer enters an embedded %s, and follows again on its return",
  (tag) => {
    // An embedded page takes the pointer without leaving the root element: no pointerleave.
    const [svg] = render(eachSet[0]);
    const frame = container.appendChild(document.createElement(tag));
    movePointer(120, 18);
    expect(turned(svg!)).toBe(true);
    frame.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
    expect(turned(svg!)).toBe(false);
    movePointer(120, 18);
    expect(turned(svg!)).toBe(true);
  },
);

it("keeps facing the pointer when it moves over an ordinary element", () => {
  const [svg] = render(eachSet[0]);
  movePointer(120, 18);
  container.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
  expect(turned(svg!)).toBe(true);
});

it("stays still under reduced motion", () => {
  media["(prefers-reduced-motion: reduce)"] = true;
  const avatars = render(everySet);
  movePointer(120, 18);
  expect(avatars.some(turned)).toBe(false);
  expect(frames).toHaveLength(0);
});

it("never turns for touch, and a touch after a mouse faces the avatars front", () => {
  const avatars = render(everySet);
  movePointer(120, 18, "touch");
  expect(avatars.some(turned)).toBe(false);
  movePointer(120, 18);
  expect(avatars.some(turned)).toBe(true);
  movePointer(120, 18, "touch");
  expect(avatars.some(turned)).toBe(false);
});

it("turns for a pen and a mouse whatever the primary pointer is, and a lifted pen faces front", () => {
  // A tablet: the primary pointer is touch, so the fine-pointer query is false.
  media["(hover: hover) and (pointer: fine)"] = false;
  const avatars = render(everySet);
  movePointer(120, 18, "pen");
  expect(avatars.some(turned)).toBe(true);
  document.documentElement.dispatchEvent(new MouseEvent("pointerleave"));
  expect(avatars.some(turned)).toBe(false);
  movePointer(120, 18, "pen");
  expect(avatars.some(turned)).toBe(true);
  document.dispatchEvent(new Event("pointercancel"));
  expect(avatars.some(turned)).toBe(false);
  movePointer(120, 18, "mouse");
  expect(avatars.some(turned)).toBe(true);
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

it("leaves a turned avatar alone when another mounts, and poses the new one at once", () => {
  const [first] = render(<BotAvatar color="#14B8A6" identity="bot-a" />);
  movePointer(120, 18);
  const before = part(first!, "eyes");
  const avatars = render(
    <>
      <BotAvatar color="#14B8A6" identity="bot-a" />
      <BotAvatar color="#8B5CF6::shape_2" identity="bot-b" />
    </>,
  );
  expect(avatars[0]).toBe(first);
  expect(before).not.toBe("");
  expect(part(first!, "eyes")).toBe(before);
  // The new avatar waits for a frame like any pass, then takes the pose without easing.
  expect(turned(avatars[1]!)).toBe(false);
  flush();
  expect(turned(avatars[1]!)).toBe(true);
  const eyes = avatars[1]!.querySelector<SVGElement>('[data-avatar-gaze="eyes"]')!;
  expect(eyes.style.transitionProperty).toBe("opacity");
  expect(part(first!, "eyes")).toBe(before);
  // The easing comes back only after a frame has rendered with the pose: two frames later.
  flush();
  expect(eyes.style.transitionProperty).toBe("opacity");
  flush();
  expect(eyes.style.transitionProperty).toBe("");
});

it("eases the first turn of an avatar that registered while no pointer was held", () => {
  const [svg] = render(eachSet[0]);
  const eyes = svg!.querySelector<SVGElement>('[data-avatar-gaze="eyes"]')!;
  // The pointer already sat near it on load: the first move turns it with its easing.
  movePointer(120, 18);
  expect(eyes.style.transform).not.toBe("");
  expect(eyes.style.transitionProperty).toBe("");
  // After the pointer left the window, an avatar that registers again eases the same way.
  document.documentElement.dispatchEvent(new MouseEvent("pointerleave"));
  const [again] = render(
    <>
      {eachSet[0]}
      <BotAvatar color="#14B8A6" identity="bot-d" />
    </>,
  ).slice(1);
  const late = again!.querySelector<SVGElement>('[data-avatar-gaze="eyes"]')!;
  movePointer(120, 18);
  expect(late.style.transform).not.toBe("");
  expect(late.style.transitionProperty).toBe("");
});

it("poses a new logo layer under a resting pointer, and only the newest layer", () => {
  // Another idle avatar keeps the page's pointer listener, and so the pointer's place, alive.
  const logo = (activity: "reading" | "idle") => (
    <>
      <BotAvatar color="#14B8A6" identity="bot-a" />
      <BotAvatar color="#F97316" identity="bot-c" avatarSet="rakazo" activity={activity} />
    </>
  );
  const [, svg] = render(logo("reading"));
  movePointer(120, 18);
  const posed = () =>
    [...svg!.querySelectorAll<SVGElement>("[data-avatar-gaze]")].map((p) => p.style.transform);
  expect(posed().some(Boolean)).toBe(false);
  render(logo("idle"));
  flush();
  expect(posed()).toHaveLength(2);
  expect(posed().every(Boolean)).toBe(true);
  const layer = svg!.querySelector("[data-avatar-gaze]")!.closest("[data-logo-layer]")!;
  expect(layer.getAttribute("data-activity")).toBe("idle");
});

it("turns an avatar that scrolls under a resting pointer", () => {
  const [svg] = render(<BotAvatar color="#14B8A6" identity="bot-a" />);
  box = new DOMRect(0, 400, 36, 36);
  movePointer(120, 18);
  expect(turned(svg!)).toBe(false);
  box = new DOMRect(0, 0, 36, 36);
  document.body.dispatchEvent(new Event("scroll"));
  flush();
  expect(turned(svg!)).toBe(true);
  box = new DOMRect(0, 400, 36, 36);
  window.dispatchEvent(new Event("resize"));
  flush();
  expect(turned(svg!)).toBe(false);
});

it("does nothing on scroll or resize while no pointer is held", () => {
  render(everySet);
  document.body.dispatchEvent(new Event("scroll"));
  window.dispatchEvent(new Event("resize"));
  expect(frames).toHaveLength(0);
  movePointer(120, 18);
  document.documentElement.dispatchEvent(new MouseEvent("pointerleave"));
  flush();
  document.body.dispatchEvent(new Event("scroll"));
  expect(frames).toHaveLength(0);
});

it("snaps a turned avatar to the front without easing when it starts working", () => {
  const [avatar] = render(<BotAvatar color="#14B8A6" identity="bot-a" />);
  movePointer(120, 18);
  const parts = [...avatar!.querySelectorAll<SVGElement>("[data-avatar-gaze]")];
  expect(parts.every((p) => p.style.transform !== "")).toBe(true);
  render(<BotAvatar color="#14B8A6" identity="bot-a" status="running" />);
  // The idle and working looks crossfade; only the turn may not slide back meanwhile.
  expect(parts.every((p) => p.style.transform === "")).toBe(true);
  expect(parts.every((p) => p.style.transitionProperty === "opacity")).toBe(true);
  // The write came between frames: the first frame's callbacks run before its style pass, so
  // the easing may only return after the second.
  flush();
  expect(parts.every((p) => p.style.transitionProperty === "opacity")).toBe(true);
  flush();
  expect(parts.every((p) => p.style.transitionProperty === "")).toBe(true);
});

it("faces front within the commit that shows the working look, before it is painted", () => {
  let parts: SVGElement[] = [];
  const painted: string[] = [];
  // Layout effects run after every cleanup of their commit and before the browser paints it.
  function Paint({ working }: { working: boolean }) {
    useLayoutEffect(() => {
      if (working) painted.push(...parts.map((p) => p.style.transform));
    }, [working]);
    return null;
  }
  const view = (working: boolean) => (
    <>
      <BotAvatar color="#14B8A6" identity="bot-a" status={working ? "running" : undefined} />
      <Paint working={working} />
    </>
  );
  const [avatar] = render(view(false));
  movePointer(120, 18);
  parts = [...avatar!.querySelectorAll<SVGElement>("[data-avatar-gaze]")];
  expect(parts.every((p) => p.style.transform !== "")).toBe(true);
  render(view(true));
  expect(painted).toEqual(parts.map(() => ""));
});

it("poses a lone avatar again when it comes back under a resting pointer", () => {
  const [avatar] = render(<BotAvatar color="#14B8A6" identity="bot-a" />);
  movePointer(120, 18);
  expect(turned(avatar!)).toBe(true);
  render(<BotAvatar color="#14B8A6" identity="bot-a" status="running" />);
  flush();
  flush();
  expect(turned(avatar!)).toBe(false);
  // Done working: the pointer never moved, and no other avatar kept its place.
  render(<BotAvatar color="#14B8A6" identity="bot-a" />);
  flush();
  expect(turned(avatar!)).toBe(true);
});

it("reads and writes only avatars that are on screen, and looks up their parts once", () => {
  let report: IntersectionObserverCallback = () => {};
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: IntersectionObserverCallback) {
        report = callback;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const reads = new Set<Element>();
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    reads.add(this);
    return box;
  });
  const lookups = vi.spyOn(SVGSVGElement.prototype, "querySelectorAll");
  const [near, away] = render(
    <>
      {eachSet[0]}
      {eachSet[1]}
    </>,
  );
  act(() =>
    report(
      [{ target: away!, isIntersecting: false } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    ),
  );
  const registered = lookups.mock.calls.length;
  reads.clear();
  movePointer(120, 18);
  movePointer(122, 20);
  expect(reads.has(near!)).toBe(true);
  expect(reads.has(away!)).toBe(false);
  expect(turned(away!)).toBe(false);
  expect(lookups.mock.calls.length).toBe(registered);
  // Back on screen, it turns toward the resting pointer at once.
  act(() =>
    report(
      [{ target: away!, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    ),
  );
  flush();
  expect(turned(away!)).toBe(true);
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
  movePointer(120, 18);
  const listeners = (spy: typeof add) =>
    spy.mock.calls.filter(([type]) => type === "scroll").length;
  expect(listeners(add)).toBe(1);
  render(null);
  expect(pointerMoves(remove)).toBe(1);
  expect(remove.mock.calls.filter(([type]) => type === "scroll")).toHaveLength(1);
  flush();
  movePointer(120, 18);
  expect(frames).toHaveLength(0);
});

it("faces every avatar front at once when reduced motion turns on, and stays there", () => {
  const [query, value] = ["(prefers-reduced-motion: reduce)", true] as const;
  const avatars = render(everySet);
  movePointer(120, 18);
  expect(avatars.some(turned)).toBe(true);
  media[query] = value;
  for (const change of [...changes]) change();
  expect(avatars.some(turned)).toBe(false);
  box = new DOMRect(0, 4, 36, 36);
  document.body.dispatchEvent(new Event("scroll"));
  flush();
  expect(avatars.some(turned)).toBe(false);
});

it("turns a logo avatar front when reduced motion turns on, and leaves no listener behind", () => {
  const node = <BotAvatar color="#F97316" identity="bot-c" avatarSet="rakazo" activity="idle" />;
  const [svg] = render(node);
  movePointer(120, 18);
  expect(turned(svg!)).toBe(true);
  media["(prefers-reduced-motion: reduce)"] = true;
  for (const change of [...changes]) change();
  expect(turned(svg!)).toBe(false);
  act(() => root.render(null));
  flush();
  expect(changes.size).toBe(0);
});
