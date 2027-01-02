import { expect, it } from "vitest";
import { createStatementNames } from "./client.js";

it("names a statement once it comes back, up to a limit", () => {
  const nameOf = createStatementNames(1);
  expect(nameOf({ sql: "a" })).toBe("");
  const name = nameOf({ sql: "a" });
  expect(name).not.toBe("");
  expect(nameOf({ sql: "a" })).toBe(name);
  nameOf({ sql: "b" });
  expect(nameOf({ sql: "b" })).toBe("");
});

it("leaves a statement unnamed when a migration can change its columns", () => {
  const nameOf = createStatementNames();
  for (const sql of ["SELECT * FROM a", "SELECT a.*, 1 FROM a"]) {
    nameOf({ sql });
    expect(nameOf({ sql })).toBe("");
  }
  nameOf({ sql: "SELECT COUNT(*) FROM a" });
  expect(nameOf({ sql: "SELECT COUNT(*) FROM a" })).not.toBe("");
});
