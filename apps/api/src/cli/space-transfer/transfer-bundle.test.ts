import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { BundleWriter, readBundle } from "./transfer-bundle.js";

describe("space transfer bundle", () => {
  it("keeps a row whole when its text holds Unicode line or paragraph separators", async () => {
    const stream = new PassThrough();
    const writer = new BundleWriter(stream);
    const text = "first second third";
    await writer.header({ schema: "s", spaceIds: ["a"], keyCheck: "k", createdAt: "t" });
    await writer.row("events", JSON.stringify({ id: "1", text }));
    await writer.end({ followUps: {} });
    stream.end();

    const records = [];
    for await (const record of readBundle(stream)) records.push(record);
    expect(records.map((record) => record.kind)).toEqual(["header", "rows", "end"]);
    expect(records[1]).toMatchObject({ table: "events", rows: [{ id: "1", text }] });
  });
});
