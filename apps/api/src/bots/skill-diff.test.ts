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

it("shows only the changed lines when they are far apart in a long text", () => {
  const before = numbered(3000);
  const after = before.with(10, "first").with(2900, "second");
  const lines = diffSkillLines(before.join("\n"), after.join("\n"));
  expect(lines.filter((line) => line.kind === "added" || line.kind === "removed")).toEqual([
    { kind: "removed", text: "line 10" },
    { kind: "added", text: "first" },
    { kind: "removed", text: "line 2900" },
    { kind: "added", text: "second" },
  ]);
});

it("shows every line of a long rewrite", () => {
  const before = numbered(1000);
  const after = before.map((line) => `new ${line}`);
  expect(diffSkillLines(before.join("\n"), after.join("\n"))).toEqual([
    ...before.map((text) => ({ kind: "removed", text })),
    ...after.map((text) => ({ kind: "added", text })),
  ]);
});
