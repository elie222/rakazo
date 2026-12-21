import { expect, it } from "vitest";
import { selectCachedFiles } from "./workspace-export.js";

it("keeps large files only in spare staging space and skips past files that do not fit", () => {
  const mib = 1024 ** 2;
  const max = 12 * 1024 * mib;
  const hints = [1200, 768, 512, 256].map((size) => ({
    name: String(size),
    bytes: size * mib,
    digest: "unused",
  }));
  const kept = (extra: number) =>
    selectCachedFiles(hints, max + extra * mib, max).map((file) => file.name);
  expect(kept(4096)).toEqual(["768", "256"]);
  expect(kept(767)).toEqual(["512"]);
  expect(kept(256)).toEqual(["256"]);
  expect(kept(0)).toEqual([]);
});

it("retains more unchanged bytes when two smaller files fit better than the largest", () => {
  const mib = 1024 ** 2;
  const hints = [600, 512, 512].map((size, index) => ({
    name: String(index),
    bytes: size * mib,
    digest: "unused",
  }));
  const max = 12 * 1024 ** 3;
  expect(selectCachedFiles(hints, max + 1024 * mib, max)).toEqual(hints.slice(1));
  expect(selectCachedFiles(hints, max + 1024 * mib - 1, max)).toEqual([hints[0]]);
});
