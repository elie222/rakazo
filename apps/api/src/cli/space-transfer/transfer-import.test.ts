import { createHash } from "node:crypto";
import { PassThrough, Readable } from "node:stream";
import type { Pool, PoolClient } from "@rakazo/db";
import { describe, expect, it } from "vitest";
import { BundleWriter } from "./transfer-bundle.js";
import { importBundle } from "./transfer-import.js";
import type { DestinationSeals } from "./transfer-keys.js";
import { TransferError } from "./transfer-selection.js";
import { TABLE_PLANS } from "./transfer-tables.js";

const EMPTY_SCHEMA_HASH = createHash("sha256").update("").digest("hex");

function fakePool(): Pool {
  const tableNames = Object.keys(TABLE_PLANS);
  const client = {
    query: async (sql: string) => {
      if (sql.includes("FROM pg_attribute")) {
        return {
          rows: tableNames.map((table) => ({
            table,
            column: "id",
            type: "text",
            nullable: false,
          })),
        };
      }
      if (sql.includes("FROM pg_index")) {
        return {
          rows: tableNames.map((table) => ({
            table,
            columns: ["id"],
          })),
        };
      }
      return { rows: [] };
    },
    release: () => {},
  } as unknown as PoolClient;

  return {
    connect: async () => client,
  } as unknown as Pool;
}

const fakeSeals = {
  assertKeyCheck: async () => {},
  assertReadable: async () => {},
} as unknown as DestinationSeals;

async function makeBundle(table: string): Promise<Readable> {
  const stream = new PassThrough();
  const writer = new BundleWriter(stream);
  const done = (async () => {
    await writer.header({
      schema: EMPTY_SCHEMA_HASH,
      spaceIds: ["space-1"],
      keyCheck: "ok",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    await writer.row(table, JSON.stringify({ id: "1" }));
    await writer.end({ followUps: {} });
    stream.end();
  })();
  const chunks = await stream.toArray();
  await done;
  return Readable.from(chunks);
}

describe("importBundle", () => {
  it("rejects rows for Object.prototype property names like toString with TransferError", async () => {
    const bundle = await makeBundle("toString");
    await expect(
      importBundle({
        pool: fakePool(),
        bundle,
        seals: fakeSeals,
        storage: undefined,
        dryRun: true,
        log: () => {},
      }),
    ).rejects.toThrow(new TransferError("The bundle has rows for toString, which does not move"));
  });
});
