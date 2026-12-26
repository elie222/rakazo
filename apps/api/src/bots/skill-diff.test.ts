import { expect, it } from "vitest";
import { diffSkillLines } from "./skill-diff.js";

const numbered = (count: number) => Array.from({ length: count }, (_, n) => `line ${n}`);

it("shows a few lines around each change and one gap for the rest", () => {
  const before = numbered(20);
  const after = before.with(10, "changed");
  expect(diffSkillLines(before.join("\n"), after.join("\n")).lines).toEqual([
    { kind: "gap", text: "" },
    ...["line 7", "line 8", "line 9"].map((text) => ({ kind: "same", text })),
    { kind: "removed", text: "line 10" },
    { kind: "added", text: "changed" },
    ...["line 11", "line 12", "line 13"].map((text) => ({ kind: "same", text })),
    { kind: "gap", text: "" },
  ]);
});

it("shows an added file as added lines and a removed one as removed lines", () => {
  expect(diffSkillLines(null, "a").lines).toEqual([{ kind: "added", text: "a" }]);
  expect(diffSkillLines("a", null).lines).toEqual([{ kind: "removed", text: "a" }]);
  expect(diffSkillLines("a", "").lines).toEqual([{ kind: "removed", text: "a" }]);
  expect(diffSkillLines(null, "a\n").lines).toEqual([{ kind: "added", text: "a" }]);
  expect(diffSkillLines("a\n", null).lines).toEqual([{ kind: "removed", text: "a" }]);
});

it("shows only the changed lines when they are far apart in a long text", () => {
  const before = numbered(3000);
  const after = before.with(10, "first").with(2900, "second");
  const { lines } = diffSkillLines(before.join("\n"), after.join("\n"));
  expect(lines.filter((line) => line.kind === "added" || line.kind === "removed")).toEqual([
    { kind: "removed", text: "line 10" },
    { kind: "added", text: "first" },
    { kind: "removed", text: "line 2900" },
    { kind: "added", text: "second" },
  ]);
});

it("shows both sides of a long rewrite and counts the changed lines left out", () => {
  const before = numbered(1000);
  const after = before.map((line) => `new ${line}`);
  expect(diffSkillLines(before.join("\n"), after.join("\n"))).toEqual({
    lines: [
      ...before.slice(0, 100).map((text) => ({ kind: "removed", text })),
      { kind: "gap", text: "" },
      ...after.slice(0, 100).map((text) => ({ kind: "added", text })),
      { kind: "gap", text: "" },
    ],
    hiddenChanges: 1800,
  });
  const added = diffSkillLines(null, numbered(200).join("\n"));
  expect(added).toMatchObject({ hiddenChanges: 0, lines: { length: 200 } });
});

it("shows every changed line of many small edits before the lines around them", () => {
  const before = numbered(600);
  const after = before.map((line, n) => (n % 20 === 10 ? `new ${line}` : line));
  const { lines, hiddenChanges } = diffSkillLines(before.join("\n"), after.join("\n"));
  const texts = (kind: string) =>
    lines.filter((line) => line.kind === kind).map(({ text }) => text);
  const changed = before.filter((_, n) => n % 20 === 10);
  expect(texts("removed")).toEqual(changed);
  expect(texts("added")).toEqual(changed.map((line) => `new ${line}`));
  expect(texts("same")).toHaveLength(140);
  expect(hiddenChanges).toBe(0);
});

it("does not show an unchanged line that holds the redaction marker as changed", () => {
  expect(diffSkillLines("Key is [redacted]\na", "Key is [redacted]\nb").lines).toEqual([
    { kind: "same", text: "Key is [redacted]" },
    { kind: "removed", text: "a" },
    { kind: "added", text: "b" },
  ]);
});

it("shows only the changed line when the line endings differ", () => {
  expect(diffSkillLines("a\r\nb\r\n", "a\nc\n").lines).toEqual([
    { kind: "same", text: "a" },
    { kind: "removed", text: "b" },
    { kind: "added", text: "c" },
    { kind: "same", text: "" },
  ]);
});
