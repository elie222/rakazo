// @vitest-environment ctrl-dom

import { CHART_CATALOG } from "@rakazo/core/plot-catalog";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Plot } from "./charts.js";
import { mount } from "./dataviz/mount-chart.test-helper.js";

afterEach(() => vi.restoreAllMocks());

describe("Plot in a Page", () => {
  it("carries a chat chart's heading, series and layered marks across without enabling links", () => {
    const root = mount(
      <Plot
        spec={{
          title: "Revenue",
          marks: [
            { type: "lineY", options: { x: "month", y: "sales", stroke: "region" } },
            { type: "dot", options: { x: "month", y: "sales", fill: "region", href: "link" } },
          ],
        }}
        data={["East", "West"].flatMap((region, index) =>
          [1, 2].map((month) => ({
            region,
            month,
            sales: month + index,
            link: "https://example.com",
          })),
        )}
      />,
    );
    expect(root.textContent).toContain("Revenue");
    expect([...root.querySelectorAll("li")].map((el) => el.textContent)).toEqual(["East", "West"]);
    expect(root.querySelectorAll('[aria-label="line"] path')).toHaveLength(2);
    expect(root.querySelectorAll("circle")).toHaveLength(4);
    for (const link of root.querySelectorAll("a")) {
      expect(link.hasAttribute("href")).toBe(false);
      expect(link.hasAttributeNS("http://www.w3.org/1999/xlink", "href")).toBe(false);
    }
  });
  it("recovers from a malformed plot when the data changes", () => {
    const host = document.createElement("div");
    const root = createRoot(host);
    act(() => root.render(<Plot spec={{ marks: [] }} />));
    expect(host.querySelector(".rk-chart-empty")).not.toBeNull();
    act(() => root.render(<Plot spec={CHART_CATALOG[0]!.spec} />));
    expect(host.querySelector(".rk-chart-empty")).toBeNull();
    expect(host.querySelector("svg")).not.toBeNull();
    act(() => root.unmount());
  });

  it("keeps both ends of long names that would read alike cut at the end", () => {
    const labels = (names: string[]) => {
      const root = mount(
        <Plot
          spec={{ marks: [{ type: "barY", options: { x: "name", y: "orders" } }] }}
          data={names.map((name) => ({ name, orders: 1 }))}
        />,
      );
      return [...root.querySelectorAll('[aria-label="x-axis tick label"] text')].map(
        (label) => label.textContent,
      );
    };
    expect(
      labels([
        "Warehouse 🇪🇬 monthly orders, 2025",
        "Warehouse 🇪🇬 monthly orders, 2026",
        "Customer acquisition cost",
      ]),
    ).toEqual([
      "Customer acquisition co…",
      "Warehouse 🇪🇬…orders, 2025",
      "Warehouse 🇪🇬…orders, 2026",
    ]);
  });

  it("tilts names that would collide and leaves ones that fit flat", () => {
    // The test DOM has no layout, so stand in for the width of a line of text.
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      return new DOMRect(0, 0, (this.textContent ?? "").length * 7, 12);
    });
    const names = (prefix: string) => {
      const root = mount(
        <Plot
          spec={{ marks: [{ type: "barY", options: { x: "name", y: "orders" } }] }}
          data={[1, 2, 3, 4, 5, 6].map((orders) => ({ name: `${prefix}${orders}`, orders }))}
        />,
      );
      return [...root.querySelectorAll('[aria-label="x-axis tick label"] text')];
    };
    const tilted = (name: Element) => name.getAttribute("transform")?.includes("rotate(-45)");
    expect(names("Shop ").some(tilted)).toBe(false);
    const long = names("Regional warehouse ");
    expect(long).toHaveLength(6);
    expect(long.every(tilted)).toBe(true);
  });
});
