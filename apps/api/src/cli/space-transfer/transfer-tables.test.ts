import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { unplannedTables } from "./transfer-tables.js";

const schema = readFileSync(
  new URL("../../../../../packages/db/prisma/schema.prisma", import.meta.url),
  "utf8",
);

describe("space transfer table plans", () => {
  it("place every table in the schema, so a new table cannot be left behind unnoticed", () => {
    const tables = [...schema.matchAll(/^model (\w+) \{\n([\s\S]*?)^\}/gm)].map(
      ([, model, body]) => body!.match(/@@map\("(\w+)"\)/)?.[1] ?? model!,
    );
    expect(unplannedTables(tables)).toEqual([]);
  });
});
