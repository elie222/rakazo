import { expect, it } from "vitest";
import { PAGE_STYLES } from "./styles.js";

it("lets a long table grow with its rows on a touch screen, so a swipe on it scrolls the page", () => {
  const capped = PAGE_STYLES.indexOf(".rk-table-scroll[data-long]{max-height:34rem");
  const touch = PAGE_STYLES.indexOf(
    "@media (pointer:coarse){.rk-table-scroll[data-long]{max-height:none;overflow-y:visible}}",
  );
  expect(capped).toBeGreaterThan(-1);
  expect(touch).toBeGreaterThan(capped);
});
