import { describe, expect, it } from "vitest";
import { lockRows } from "./row-locks.js";

function transaction() {
  const locked: Array<{ sql: string; ids: unknown }> = [];
  const tx = {
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      locked.push({ sql: strings.join("?"), ids: values.find(Array.isArray) });
      return [];
    },
  };
  return { tx: tx as unknown as Parameters<typeof lockRows>[0], locked };
}

describe("lockRows", () => {
  it("locks tables in the shared order and ids in sorted order, whatever order it is given", async () => {
    const { tx, locked } = transaction();
    await lockRows(tx, {
      bot_mcp_servers: "a1",
      bots: ["b2", "b1", "b2"],
      threads: "t1",
      mcp_servers: "m1",
      spaces: "s1",
    });
    expect(locked.map((lock) => lock.ids)).toEqual([["s1"], ["m1"], ["t1"], ["b1", "b2"], ["a1"]]);
  });

  it("fails a test whose transaction takes a lock that sorts before one it already holds", async () => {
    const { tx } = transaction();
    await lockRows(tx, { threads: "t1", bots: "b1" });
    await lockRows(tx, { threads: "t1" });
    await lockRows(tx, { bots: "b2" });
    await expect(lockRows(tx, { runs: "r1" })).rejects.toThrow(
      "Row lock runs:r1 taken after bots:b2",
    );
    await expect(lockRows(transaction().tx, { threads: "t1" })).resolves.toEqual([]);
  });
});
