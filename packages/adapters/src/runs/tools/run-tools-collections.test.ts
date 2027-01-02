import { describe, expect, it } from "vitest";
import type { RunContext } from "../assembly/run-context.js";
import type { ToolCall } from "./run-tool-gate.js";
import { collectionTools } from "./run-tools-collections.js";

const fields = [
  { id: "title", name: "Name", type: "text", primary: true },
  { id: "value", name: "Value", type: "number" },
];

function save(args: Record<string, unknown>, write?: () => never) {
  const at = new Date("2026-01-01T00:00:00Z");
  const list = { id: "list-1", spaceId: "space-1", archivedAt: null, fields, views: [] };
  let saved = 0;
  const tx = {
    collectionRecord: {
      create: async ({ data }: { data: object }) => {
        write?.();
        return { ...data, id: `record-${++saved}`, createdAt: at, updatedAt: at };
      },
    },
    collectionRecordKey: { findMany: async () => [] },
  };
  const prisma = {
    collection: {
      create: async () => ({ ...list, createdAt: at, updatedAt: at }),
      findFirst: async () => list,
    },
    $transaction: async (run: (client: typeof tx) => unknown) => run(tx),
  };
  const ctx = {
    deps: { prisma },
    bot: { id: "bot-1", name: "Bot" },
    run: { spaceId: "space-1", userId: "user-1" },
    privateMemberUserId: null,
    secrets: [],
  } as unknown as RunContext;
  const call = {
    args,
    effectKey: "effect-1",
    finish: async (result: unknown) => result,
  } as unknown as ToolCall;
  return collectionTools.save_collection!(ctx, call);
}

const good = { values: { title: "Acme", value: 1 } };
const bad = { values: { title: "Initech", value: "many" } };

describe("save_collection", () => {
  it("reports what it kept when a later record is refused", async () => {
    const result = await save({ name: "Deals", fields, records: [good, good, bad] });
    expect(result).toMatchObject({
      error: expect.stringMatching(/^Saved 2 of 3 .*"Value" .*list-1/),
      collection: { id: "list-1" },
      records: [{ id: "record-1" }, { id: "record-2" }],
    });
  });

  it("still throws for a lone refused record and for failures the caller did not cause", async () => {
    await expect(save({ collection_id: "list-1", records: [bad] })).rejects.toThrow('"Value"');
    await expect(
      save({ collection_id: "list-1", records: [good, good] }, () => {
        throw new Error("database is down");
      }),
    ).rejects.toThrow("database is down");
  });
});
