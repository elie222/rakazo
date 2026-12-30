// @vitest-environment ctrl-dom

import { describe, expect, it } from "vitest";
import { mount } from "./mount-chart.test-helper.js";
import { Scatter } from "./scatter.js";

const axes = { x: { floor: 0, ceiling: 4 }, y: { floor: 0, ceiling: 10 } };

function trendLine(svg: Element) {
  const line = svg.querySelector(".rk-trend");
  return line ? ["x1", "y1", "x2", "y2"].map((key) => Number(line.getAttribute(key))) : null;
}
function throughDots(svg: Element, first: number, last: number) {
  const dots = svg.querySelectorAll(".rk-dot circle");
  return [first, last].flatMap((index) =>
    ["cx", "cy"].map((key) => Number(dots[index]!.getAttribute(key))),
  );
}
describe("Scatter trend line", () => {
  it("clips a horizontal fit to both ends of the visible x range without removing dots", () => {
    const points = [-2, 0, 4, 8].map((x) => ({ x, y: 3 }));
    const svg = mount(<Scatter {...axes} points={points} trend />);
    expect(svg.querySelectorAll(".rk-dot circle")).toHaveLength(points.length);
    expect(trendLine(svg)).toEqual(throughDots(svg, 1, 2));
  });

  it.each([
    {
      name: "a horizontal fit above the y range",
      points: [
        { x: 1, y: 15 },
        { x: 3, y: 15 },
      ],
    },
    {
      name: "a sloping fit above the y range",
      points: [
        { x: 1, y: 12 },
        { x: 3, y: 14 },
      ],
    },
    {
      name: "a fit to the right of the x range",
      points: [
        { x: 5, y: 3 },
        { x: 7, y: 3 },
      ],
    },
  ])("omits $name", ({ points }) => {
    const svg = mount(<Scatter {...axes} points={points} trend />);
    expect(trendLine(svg)).toBeNull();
  });

  it.each([5, -5])("clips a slope of %d at the visible y bounds", (slope) => {
    const points = [-1, 1, 3, 5].map((x) => ({ x, y: 5 + slope * (x - 2) }));
    const svg = mount(<Scatter {...axes} points={points} trend />);
    expect(trendLine(svg)).toEqual(throughDots(svg, 1, 2));
  });

  it("keeps the fit within the observed x values on automatic axes", () => {
    const points = [
      { x: 1, y: 2 },
      { x: 3, y: 4 },
      { x: 6, y: 7 },
    ];
    const svg = mount(<Scatter points={points} trend />);
    const [x1, , x2] = trendLine(svg)!;
    const [first, , last] = throughDots(svg, 0, 2);
    expect([x1, x2]).toEqual([first, last]);
  });
});
