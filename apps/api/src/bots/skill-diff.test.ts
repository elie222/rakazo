import { expect, it } from "vitest";
import { diffSkillLines } from "./skill-diff.js";

const numbered = (count: number) => Array.from({ length: count }, (_, n) => `line ${n}`);

it("shows a few lines around each change and one gap for the rest", () => {
  const before = numbered(20);
  const after = before.with(10, "changed");
  expect(diffSkillLines(before.join("\n"), after.join("\n"))).toEqual([
    { kind: "gap", text: "" },
    ...["line 7", "line 8", "line 9"].map((text) => ({ kind: "same", text })),
    { kind: "removed", text: "line 10" },
    { kind: "added", text: "changed" },
    ...["line 11", "line 12", "line 13"].map((text) => ({ kind: "same", text })),
    { kind: "gap", text: "" },
  ]);
});

it("shows an added file as added lines and a removed one as removed lines", () => {
  expect(diffSkillLines(null, "a")).toEqual([{ kind: "added", text: "a" }]);
  expect(diffSkillLines("a", null)).toEqual([{ kind: "removed", text: "a" }]);
});

it("bounds a rewrite of a very long text", () => {
  const lines = diffSkillLines(numbered(5000).join("\n"), numbered(5000).reverse().join("\n"));
  expect(lines).toHaveLength(401);
  expect(lines.at(-1)?.kind).toBe("gap");
});
