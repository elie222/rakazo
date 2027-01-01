// @vitest-environment ctrl-dom

import { describe, expect, it } from "vitest";
import { LineChart } from "./charts.js";
import { mount } from "./dataviz/mount-chart.test-helper.js";

const points = [
  { label: "Jan", value: 5 },
  { label: "Feb", value: 8 },
  { label: "Mar", value: 6 },
  { label: "Apr", value: 9 },
];

function render(values: number[], primary = points) {
  return mount(<LineChart points={primary} secondary={{ label: "Target", values }} />);
}

function comparisonPath(root: Element) {
  return root.querySelector(".rk-line-secondary path")?.getAttribute("d");
}
function comparisonDots(root: Element) {
  return root.querySelectorAll(".rk-line-secondary + .rk-line-dot circle");
}
describe("LineChart comparison dots", () => {
  it("marks a lone point, which draws no line, with a dot and its value", () => {
    const one = mount(<LineChart points={[{ label: "06:00", value: 1840 }]} />);
    expect(one.querySelectorAll(".rk-line-dot circle")).toHaveLength(1);
    expect(one.querySelector(".rk-line-value")?.textContent).toBe("1,840");
    // Joined points draw a line and no dots on a single series.
    expect(
      mount(<LineChart points={[{ value: 1 }, { value: 2 }]} />).querySelector(
        ".rk-line-dot circle",
      ),
    ).toBeNull();
  });

  it.each([
    { name: "with a primary line", base: points },
    { name: "without a primary line", base: [] },
  ])("marks a lone comparison value $name", ({ base }) => {
    const markup = render([7], base);
    expect(comparisonPath(markup)).toMatch(/^M[^L]+$/);
    expect(comparisonDots(markup)).toHaveLength(1);
  });

  it("marks isolated finite values without drawing across gaps", () => {
    const markup = render([0, Number.NaN, 2, 3, Number.POSITIVE_INFINITY, -1]);
    expect(comparisonPath(markup)?.match(/[ML]/g)).toEqual(["M", "M", "L", "M"]);
    expect(comparisonDots(markup)).toHaveLength(2);
  });

  it("keeps continuous comparisons dashed, and keeps primary-only markers", () => {
    const continuous = render([1, 2, 3]);
    expect(comparisonPath(continuous)?.match(/[ML]/g)).toEqual(["M", "L", "L"]);
    expect(comparisonDots(continuous)).toHaveLength(0);
    const primaryOnly = mount(<LineChart points={[{ value: 5 }]} />);
    expect(comparisonPath(primaryOnly)).toBeUndefined();
    expect(primaryOnly.querySelector(".rk-line-dot circle")).not.toBeNull();
  });
});
