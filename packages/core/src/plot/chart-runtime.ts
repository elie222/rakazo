/// <reference lib="dom" />
import type { MessageBlock } from "@autobots/contracts";
import { buildPlotParts, interactivePlotSpec } from "./plot-spec.js";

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
      const parts = buildPlotParts(interactivePlotSpec(spec), data, document, {
        width,
        height,
      });
      const svg = parts.svg as SVGSVGElement;
      svg.style.setProperty("--plot-background", "Canvas");
      const swatches = parts.swatches.map(({ label, color }) => {
        const item = document.createElement("li");
        const swatch = document.createElement("span");
        swatch.style.backgroundColor = color;
        item.append(swatch, label);
        return item;
      });
      // A chart frame has no link confirmation UI. Keep its marks in the frame.
      for (const link of parts.plotted.querySelectorAll("a")) {
        link.removeAttribute("href");
        link.removeAttributeNS("http://www.w3.org/1999/xlink", "href");
      }
      title.textContent = parts.title ?? "";
      title.hidden = !parts.title;
      legend.replaceChildren(...swatches);
      legend.hidden = swatches.length === 0;
      element.removeAttribute("role");
      element.replaceChildren(parts.plotted);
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
