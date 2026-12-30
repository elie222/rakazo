import { expect, it } from "vitest";
import { hasRemainingImports } from "./remaining-imports";

it("keeps the remaining bots available after reviewing one bot without groups", () => {
  const rows = [{ id: "a" }, { id: "b" }];
  const created = new Map<string, unknown>();
  expect(hasRemainingImports(rows, "a", created, false)).toBe(true);
  created.set("a", {});
  expect(hasRemainingImports(rows, "b", created, false)).toBe(false);
  expect(hasRemainingImports(rows, "b", created, true)).toBe(true);
});
