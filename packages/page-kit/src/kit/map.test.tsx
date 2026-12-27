// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkPageSource } from "../validate.js";
import { around, PlaceMap } from "./map.js";

// The map itself is drawn in apps/web/e2e/pages/page-map.spec.ts.
const posted: { id: string; file: string }[] = [];
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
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
  act(async () => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "rakazo-page:map-answer", id: posted[0]!.id, ...data },
        source: window,
      }),
    );
  });
const rows = () => [...host.querySelectorAll(".rk-row")].map((row) => row.textContent);

describe("page map", () => {
  it("lists every place, and says which ones have no usable position", () => {
    act(() =>
      root.render(
        <PlaceMap
          markers={[
            { lat: 0, lng: 0, label: "Origin", category: "Hike", detail: "7:30 AM" },
            { lat: 0, lng: 0, label: "Same spot" },
            { lat: 139.7, lng: 35.6, label: "Swapped", detail: "Closed Mondays" },
            { lat: "48.8" as never, lng: 2.3, label: "Text" },
            { label: "Unknown" },
            { detail: "Nothing else" },
          ]}
        />,
      ),
    );
    expect(rows()).toEqual([
      "1Origin7:30 AMHike",
      "2Same spot",
      "3Swapped · No map positionClosed Mondays",
      "4Text · No map position",
      "5Unknown · No map position",
      "6No map positionNothing else",
    ]);
    expect(posted.map(({ file }) => file)).toContain("library");
  });

  it("frames one spot as a spot, whatever its longitude", () => {
    for (let at = -1_800_000; at <= 1_800_000; at += 37) {
      const lng = at / 10_000;
      for (const spot of [
        [[40, lng]],
        [
          [40, lng],
          [40, lng],
        ],
      ] as [number, number][][]) {
        const [[west], [east]] = around(spot);
        if (!(east >= west && east - west < 1e-6)) throw new Error(`${lng}: ${west} to ${east}`);
      }
    }
  });

  it("says so when a route has no map to be drawn on", async () => {
    act(() =>
      root.render(
        <PlaceMap
          routes={[
            {
              points: [
                [0, 0],
                [1, 1],
              ],
            },
          ]}
        />,
      ),
    );
    expect(host.querySelector("[role=status]")).toBeNull();
    await answer({ off: true });
    expect(host.textContent).toBe("A map can't be shown here.");
  });

  it("asks for no map without a usable position", () => {
    act(() => root.render(<PlaceMap markers={[{ label: "Unknown" }]} />));
    expect(posted).toEqual([]);
    expect(rows()).toHaveLength(1);
  });

  it("keeps the list and says so when the map fails, but not on a server without maps", async () => {
    const places = [{ lat: 0, lng: 0, label: "Origin" }];
    act(() => root.render(<PlaceMap markers={places} />));
    await answer({ off: true });
    expect(host.querySelector("[role=status]")).toBeNull();
    await answer({ off: false });
    expect(host.querySelector("[role=status]")).toBeNull();

    act(() => root.render(<PlaceMap key="again" markers={places} />));
    posted.splice(0, posted.length - 1);
    await answer({ off: false });
    expect(host.querySelector("[role=status]")?.textContent).toContain("couldn't load fully");
    expect(rows()).toEqual(["1Origin"]);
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

  it("points out coordinates out of range elsewhere on a page with a map", () => {
    const page = (tag: string) =>
      checkPageSource(
        `const places = [
          { lat: 139.7, lng: 35.6 }];
        export default () => <Page title="T"><${tag} markers={places} /></Page>;`,
      );
    expect(page("PlaceMap")).toMatchObject({
      ok: true,
      warnings: [
        "line 2: lat 139.7 must be between -85 and 85. PlaceMap lists that place without a pin.",
      ],
    });
    expect(page("Rows")).not.toHaveProperty("warnings.0");
  });
});
