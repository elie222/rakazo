import { PassThrough, Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { BundleWriter, readBundle } from "./transfer-bundle.js";

const header = { schema: "s", spaceIds: ["a"], keyCheck: "k", createdAt: "t" };

async function bundleLines(write: (writer: BundleWriter) => Promise<void>) {
  const stream = new PassThrough();
  const writer = new BundleWriter(stream);
  const done = (async () => {
    await writer.header(header);
    await write(writer);
    await writer.end({ followUps: {} });
    stream.end();
  })();
  const text = (await stream.toArray()).join("");
  await done;
  return text.split(/(?<=\n)/);
}

describe("space transfer bundle", () => {
  it("rejects trailing JSON even when it looks like end of input", async () => {
    const lines = await bundleLines(async () => {});
    const input = Readable.from([...lines, "null\n", ...lines]);
    await expect(Readable.from(readBundle(input)).toArray()).rejects.toThrow("continues after");
  });

  it("keeps a row whole when its text holds Unicode line or paragraph separators", async () => {
    const text = "first second third";
    const lines = await bundleLines((writer) =>
      writer.row("events", JSON.stringify({ id: "1", text })),
    );

    const records = [];
    for await (const record of readBundle(Readable.from(lines))) records.push(record);
    expect(records.map((record) => record.kind)).toEqual(["header", "rows", "end"]);
    expect(records[1]).toMatchObject({ table: "events", rows: [{ id: "1", text }] });
  });

  it("reads no further ahead than it uses while a stored file is still being written", async () => {
    const lines = await bundleLines((writer) =>
      writer.object(
        "homes/a/1",
        Readable.from(Array.from({ length: 64 }, () => Buffer.alloc(1024 * 1024, 1))),
      ),
    );
    let pulled = 0;
    const input = Readable.from(
      (function* () {
        for (const line of lines) {
          pulled++;
          yield line;
        }
      })(),
    );

    for await (const record of readBundle(input)) {
      if (record.kind !== "object") continue;
      for await (const _ of record.body) break;
      // 64 chunk lines follow; a reader that queued them all would have pulled every one.
      expect(pulled).toBeLessThan(32);
      break;
    }
  });

  it("counts rows accurately when a table name matches an Object.prototype property", async () => {
    const stream = new PassThrough();
    const writer = new BundleWriter(stream);
    await writer.row("toString", JSON.stringify({ id: "1" }));
    expect(writer.rows.toString).toBe(1);
    stream.end();
  });
});
