import { describe, expect, it } from "vitest";
import { parseFindEntries } from "./workspace-shell.js";

const record = (...fields: string[]) => `${fields.join("\0")}\0`;

describe("parseFindEntries", () => {
  it("reads names with spaces and an empty listing", () => {
    expect(parseFindEntries("")).toEqual([]);
    expect(parseFindEntries(record("my notes.txt", "f", "12", "755"))).toEqual([
      { path: "my notes.txt", type: "f", size: 12, mode: 0o755 },
    ]);
  });

  it.each([
    ["an empty size", record("a", "f", "", "644")],
    ["a non-decimal size", record("a", "f", "1e3", "644")],
    ["a non-octal mode", record("a", "f", "1", "689")],
    ["an empty mode", record("a", "f", "1", "")],
    ["an unknown type", record("a", "x", "1", "644")],
  ])("refuses %s", (_label, output) => {
    expect(() => parseFindEntries(output)).toThrow("malformed file listing");
  });
});
