// @vitest-environment ctrl-dom

import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import type { OverlayFrame } from "../main/point-ask/point-overlays.js";

const here = import.meta.dirname;
type Chip = { textContent: string | null; style: { top: string } };
const page = (
  globalThis as unknown as {
    document: { body: { innerHTML: string }; querySelectorAll(query: string): ArrayLike<Chip> };
  }
).document;

it("labels every picked element, and under it when the composer sits above", () => {
  const html = readFileSync(path.join(here, "point-overlay.html"), "utf8");
  page.body.innerHTML = /<body>([\s\S]*)<script/.exec(html)![1]!;
  let show: (frame: OverlayFrame) => void = () => {};
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {} }));
  vi.stubGlobal("rakazoPointOverlay", {
    onFrame: (listener: typeof show) => {
      show = listener;
    },
  });
  new Function(readFileSync(path.join(here, "point-overlay.js"), "utf8"))();
  const picks = [
    { rect: { x: 40, y: 100, width: 80, height: 24 }, app: "Sheets", label: "32,000" },
    { rect: { x: 40, y: 200, width: 80, height: 24 }, app: "Mail", label: "Launch review" },
  ];
  const frame = { bot: null, picks, notice: null, cursor: null, held: true };
  const chips = () =>
    Array.from(page.querySelectorAll("#marks .chip"), (chip) => [chip.textContent, chip.style.top]);
  show({ ...frame, hover: { kind: "target", ...picks[0]! }, below: false });
  expect(page.querySelectorAll("#marks .mark")).toHaveLength(2);
  expect(chips()).toEqual([
    ["Sheets32,000", "93px"],
    ["MailLaunch review", "193px"],
  ]);
  show({ ...frame, hover: null, below: true });
  expect(chips().map(([, top]) => top)).toEqual(["131px", "231px"]);
  vi.unstubAllGlobals();
});
