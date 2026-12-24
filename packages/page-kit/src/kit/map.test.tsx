// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkPageSource } from "../validate.js";
import { PlaceMap } from "./map.js";

const posted: { id: string; view: Record<string, number> }[] = [];
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private seen: (entries: object[]) => void) {}
      observe() {
        this.seen([{ contentRect: { width: 640 } }]);
      }
      disconnect() {}
    },
  );
  vi.spyOn(window, "postMessage").mockImplementation((message) => {
    posted.push(message as (typeof posted)[number]);
  });
  posted.length = 0;
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const answer = (data: object) =>
  act(() => {
    window.dispatchEvent(new MessageEvent("message", { data, source: window }));
  });
const draw = () =>
  answer({
    type: "rakazo-page:map-answer",
    id: posted.at(-1)!.id,
    image: "data:image/svg+xml,%3Csvg%2F%3E",
    attribution: "Fake Maps",
  });

describe("page map", () => {
  it("lists the places until the host draws them, then pins them on the picture", () => {
    const markers = [
      { lat: 0, lng: 0, label: "Origin", category: "Hike", detail: "7:30 AM" },
      { lat: 0, lng: 1, label: "East" },
      { lat: 200, lng: 0, label: "Nowhere" },
    ];
    const render = (places: typeof markers) =>
      act(() =>
        root.render(<PlaceMap markers={places} routes={[{ points: [[Number.NaN, 0]] }]} />),
      );
    render(markers);
    expect(host.querySelector("img")).toBeNull();
    expect(host.textContent).toContain("Origin7:30 AMHike");
    expect(host.textContent).not.toContain("Nowhere");
    expect(posted.at(-1)!.view).toMatchObject({ lat: 0, width: 640, height: 360 });
    expect(posted.at(-1)!.view.lng).toBeCloseTo(0.5);

    draw();
    const { zoom } = posted.at(-1)!.view;
    const [origin, east] = [...host.querySelectorAll<HTMLElement>(".rk-map-place")];
    // Web Mercator with 256px tiles: one degree of longitude is this share of the picture.
    const degree = ((256 * 2 ** zoom!) / 360 / 640) * 100;
    expect(Number.parseFloat(east!.style.left) - Number.parseFloat(origin!.style.left)).toBeCloseTo(
      degree,
    );
    expect(origin!.style.top).toBe("50%");

    const pin = origin!.querySelector("button")!;
    expect(pin.getAttribute("aria-label")).toBe("1, Origin, Hike, 7:30 AM");
    act(() => pin.click());
    expect(host.querySelector(".rk-map-popup")?.textContent).toBe("OriginHike7:30 AM");
    act(() => {
      pin.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(host.querySelector(".rk-map-popup")).toBeNull();

    const zoomIn = () =>
      act(() => host.querySelector<HTMLButtonElement>('[aria-label="Zoom in"]')!.click());
    zoomIn();
    expect(posted.at(-1)!.view.zoom).toBe(zoom! + 1);
    // A failed zoom keeps the picture of the same places, and can be tried again.
    const asked = posted.length;
    answer({ type: "rakazo-page:map-answer", id: posted.at(-1)!.id });
    expect(host.querySelector("img")).not.toBeNull();
    expect(posted).toHaveLength(asked);
    zoomIn();
    expect(posted.at(-1)!.view.zoom).toBe(zoom! + 1);
    answer({ type: "rakazo-page:map-answer", id: posted.at(-1)!.id });

    // A new place inside the same view is on the picture already, so a failed zoom keeps it.
    render([...markers, { lat: 0, lng: 0.5, label: "Middle" }]);
    zoomIn();
    answer({ type: "rakazo-page:map-answer", id: posted.at(-1)!.id });
    expect(host.querySelector("img")).not.toBeNull();
  });

  it("moves with a drag, and drops to the list when new places cannot be drawn", () => {
    const at = (lng: number) =>
      act(() => root.render(<PlaceMap markers={[{ lat: 0, lng, label: `At ${lng}` }]} />));
    at(0);
    draw();
    const card = host.querySelector<HTMLElement>(".rk-map-card")!;
    card.setPointerCapture = () => {};
    Object.defineProperties(card, { clientWidth: { value: 640 }, clientHeight: { value: 360 } });
    const point = (type: string, clientX: number) =>
      act(() => {
        card.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX }));
      });
    point("pointerdown", 100);
    point("pointermove", 164);
    const pin = host.querySelector<HTMLElement>(".rk-map-place")!;
    expect(pin.style.left).toBe("60%");
    const asked = posted.length;
    point("pointerup", 164);
    // The old picture stays where it was let go until the one asked for arrives.
    expect(posted).toHaveLength(asked + 1);
    expect(posted.at(-1)!.view.lng).toBeLessThan(0);
    expect(Number.parseFloat(pin.style.left)).toBeCloseTo(60);
    expect(host.querySelector("img")!.style.translate).toContain("10");
    draw();
    expect(host.querySelector("img")!.style.translate).toBe("0% 0%");

    at(50);
    expect(posted.at(-1)!.view.lng).toBeCloseTo(50);
    answer({ type: "rakazo-page:map-answer", id: posted.at(-1)!.id });
    expect(host.querySelector("img")).toBeNull();
    expect(host.textContent).toContain("At 50");
  });

  it("draws a route the short way over the date line, on every copy of the world", () => {
    const routes = [
      {
        points: [
          [0, 179],
          [0, -179],
        ] as [number, number][],
      },
      {
        points: [
          [0, 100],
          [0, -160],
          [0, -60],
          [0, 0],
        ] as [number, number][],
      },
    ];
    act(() => root.render(<PlaceMap center={[0, 0]} zoom={3} routes={routes} />));
    draw();
    const drawn = [...host.querySelectorAll("polyline")].map((line) =>
      line
        .getAttribute("points")!
        .split(" ")
        .map((point) => Number.parseFloat(point)),
    );
    // The short hop over the date line never passes the middle of a view half a world away.
    for (const [from, to] of drawn.slice(0, 3)) {
      expect(Math.abs(to! - from!)).toBeLessThan(5);
      expect(Math.abs(from! - 50)).toBeGreaterThan(100);
    }
    // The long route runs on eastwards past the date line and still arrives in the view.
    expect(drawn.slice(3).map((xs) => Math.round(xs.at(-1)!))).toContain(50);
  });

  it("shows only the kind of picture the host sends", () => {
    act(() => root.render(<PlaceMap markers={[{ lat: 0, lng: 0, label: "Origin" }]} />));
    for (const image of [
      "javascript:alert(1)",
      "https://example.com/map.svg",
      "data:text/html,<script></script>",
      "data:image/png;base64,AA==",
    ]) {
      answer({ type: "rakazo-page:map-answer", id: posted.at(-1)!.id, image, attribution: "" });
      expect(host.querySelector("img")).toBeNull();
    }
    draw();
    expect(host.querySelector("img")).not.toBeNull();
  });

  it("lists the places when no picture can hold them all", () => {
    const at = (...lngs: number[]) =>
      act(() =>
        root.render(
          <PlaceMap markers={lngs.map((lng) => ({ lat: 0, lng, label: `At ${lng}` }))} />,
        ),
      );
    at(0);
    draw();
    at(0, 120);
    expect(host.querySelector("img")).toBeNull();
    expect(host.textContent).toContain("At 120");
  });

  it("rejects coordinates a page writes out of range, not ones it computes", () => {
    expect(
      checkPageSource(
        `const stats = { lat: 120 };
        export default () => <Page title="T"><PlaceMap center={[90 / 2, 360 - 300]} markers={[{ lat: 90 / 2, lng: 200 - 90 }]} /><PlaceMap center={[[40, 200][0], 0]} /><Rows rows={[{ lat: 120 }]} /></Page>;
        const later = { lng: 500 };`,
      ),
    ).toMatchObject({ ok: true });
    const check = checkPageSource(
      `export default () => <Page title="T"><PlaceMap center={[0, -200]} markers={[{ lat: 91, lng: 0 }]} /></Page>;`,
    );
    expect(check).toMatchObject({
      ok: false,
      errors: [
        "line 1: lng -200 must be between -180 and 180.",
        "line 1: lat 91 must be between -85 and 85.",
      ],
    });
  });
});
