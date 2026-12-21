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
