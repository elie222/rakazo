// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { Heatmap } from "./heatmap.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement | null = null;
let root: ReturnType<typeof createRoot> | null = null;

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  host?.remove();
  root = null;
  host = null;
});

function renderHeatmap() {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root!.render(
      <Heatmap
        rows={["Mon", "Tue"]}
        columns={["AM", "PM"]}
        values={[
          [1, 2],
          [3, 4],
        ]}
      />,
    );
  });
  const grid = host.querySelector<HTMLElement>(".rk-heatmap");
  if (!grid) throw new Error("Expected heatmap grid");
  return { host, grid };
}

describe("Heatmap keyboard navigation", () => {
  it.each(["toString", "constructor"])(
    "ignores Object.prototype key %s without preventing default or clearing focus",
    (key) => {
      const { host: container, grid } = renderHeatmap();

      act(() => {
        grid.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      });
      expect(container.querySelector('[data-cell="0-0"]')?.getAttribute("data-active")).toBe(
        "true",
      );

      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      act(() => {
        grid.dispatchEvent(event);
      });

      expect(event.defaultPrevented).toBe(false);
      expect(container.querySelector('[data-cell="0-0"]')?.getAttribute("data-active")).toBe(
        "true",
      );
    },
  );
});
