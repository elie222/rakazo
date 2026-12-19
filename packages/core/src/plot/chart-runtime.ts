/// <reference lib="dom" />
import type { MessageBlock } from "@rakazo/contracts";
import { drawFramedPlot } from "./plot-spec.js";

function showChart() {
  const element = document.getElementById("plot");
  const title = document.querySelector("h1");
  const legend = document.querySelector("ul");
  const boot = document.getElementById("chart-data")?.textContent;
  if (!element || !title || !legend || !boot) return;
  const { spec, data } = JSON.parse(boot) as Pick<
    Extract<MessageBlock, { kind: "chart" }>,
    "spec" | "data"
  >;
  let width = 0;
  let height = 0;
  const draw = () => {
    const nextWidth = element.clientWidth;
    const nextHeight = element.clientHeight;
    if (nextWidth <= 0 || (nextWidth === width && nextHeight === height)) return;
    width = nextWidth;
    height = nextHeight;
    try {
      drawFramedPlot({ element, title, legend }, spec, data, width, height);
    } catch (error) {
      console.error("Could not render chart", error);
      element.setAttribute("role", "alert");
      element.textContent = "Could not render chart";
    }
  };
  draw();
  new ResizeObserver(draw).observe(element);
}

showChart();
