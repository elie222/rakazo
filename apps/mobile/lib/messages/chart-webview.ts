import type { MessageBlock } from "@rakazo/contracts";
import { chartViewerDocument } from "@rakazo/core";
import { pageMessage } from "../pages/pages";

/** Room for a title, a short legend and a readable plot, held while a chart loads. */
export const CHART_MIN_HEIGHT = 320;
const CHART_MAX_HEIGHT = 1280;

/**
 * Most charts fit the card. Many rows or a long legend need more, so the plot keeps its rows far
 * enough apart to read, up to 60 of them as Plot itself does, and reports the height it takes.
 *
 * Plot opens a point's values as a finger lands, and iOS never tells the page that the touch then
 * scrolled the chat or opened its menu. So Plot sees only taps: near a point they open its values,
 * anywhere else they close them.
 */
const TOUCH_CARD = `<style>
  body { -webkit-user-select: none; user-select: none; -webkit-tap-highlight-color: transparent; }
</style>
<script>
(() => {
  const plot = document.getElementById("plot");
  const count = (name) => {
    const scale = plot.firstElementChild?.scale?.(name);
    return scale?.step ? scale.domain.length : 0;
  };
  new ResizeObserver(() => {
    const rows = (count("y") || 3) * (count("fy") || 1);
    const needed = Math.max(180, Math.min(60, rows) * 16 + 60);
    plot.style.minHeight = needed + "px";
    // Never the plot's own height, which follows the card's and would keep growing it.
    const height = Math.ceil(plot.getBoundingClientRect().top + needed) + 12;
    postMessage({ type: "rakazo-chart:height", height });
  }).observe(plot);
  const skipTouch = (event) => event.pointerType === "touch" && event.stopPropagation();
  addEventListener("pointerenter", skipTouch, true);
  addEventListener("pointermove", skipTouch, true);
  plot.parentElement.addEventListener("click", ({ clientX, clientY }) =>
    plot.firstElementChild?.dispatchEvent(new PointerEvent("pointermove", { clientX, clientY })),
  );
})();
</script>`;

/** The shared chart viewer, fitted to a card in a chat that scrolls under a finger. */
export function chartCardDocument(
  runtime: string,
  block: Extract<MessageBlock, { kind: "chart" }>,
  theme: "light" | "dark",
): string {
  return chartViewerDocument(runtime, block, theme) + TOUCH_CARD;
}

/** The height a chart reported, within reason, or null for any other message. */
export function chartCardHeight(data: string): number | null {
  const message = pageMessage(data) as { type?: unknown; height?: unknown } | null;
  if (
    message?.type !== "rakazo-chart:height" ||
    typeof message.height !== "number" ||
    !Number.isFinite(message.height)
  )
    return null;
  return Math.min(CHART_MAX_HEIGHT, Math.max(CHART_MIN_HEIGHT, message.height));
}
