import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { expect, it } from "vitest";
import { StoredPart } from "./home-archive.js";
import { compressHome, decodeHome } from "./home-blocks.js";
import { homePartGroups } from "./home-incremental.js";

it("decodes mixed raw and compressed blocks across fragmented headers", async () => {
  const raw = createHash("shake256", { outputLength: 2 ** 21 })
    .update("raw fixture")
    .digest();
  const input = Buffer.concat([raw, Buffer.alloc(4096)]);
  const encoded = await buffer(compressHome(Readable.from([input])));
  expect(encoded.length).toBeGreaterThan(raw.length);
  expect(encoded.length).toBeLessThan(input.length);
  const parts = [encoded.subarray(0, 1), encoded.subarray(1, 9), encoded.subarray(9)];
  expect((await buffer(decodeHome(Readable.from(parts)))).equals(input)).toBe(true);
});

it("rejects truncated blocks and bounds decompression by the declared size", async () => {
  const encoded = await buffer(compressHome(Readable.from([Buffer.alloc(4096)])));
  const read = (bytes: Buffer) => buffer(decodeHome(Readable.from([bytes])));
  await expect(read(encoded.subarray(0, -1))).rejects.toThrow("truncated");
  encoded.writeUInt32BE(2 ** 21 + 1, 5);
  await expect(read(encoded)).rejects.toThrow("Invalid home block lengths");
  encoded.writeUInt32BE(4095, 5);
  await expect(read(encoded)).rejects.toThrow();
  encoded.writeUInt32BE(4097, 5);
  await expect(read(encoded)).rejects.toThrow("Incorrect home block size");
});

it("packs a hundred thousand one-MiB files within the backup index budget", async () => {
  const header = Buffer.alloc(32);
  const payload = Buffer.alloc(1024 ** 2);
  async function* archive() {
    for (let i = 0; i < 100_000; i++) {
      yield header;
      yield payload;
    }
    yield Buffer.alloc(1);
  }
  let count = 0;
  let bytes = 0;
  let largest = 0;
  for await (const group of homePartGroups(archive())) {
    if (group instanceof StoredPart) throw new Error("Unexpected stored part");
    const size = group.reduce((n, chunk) => n + chunk.length, 0);
    largest = Math.max(largest, size);
    bytes += size;
    count++;
  }
  expect(bytes).toBe(100_000 * (header.length + payload.length) + 1);
  expect(largest).toBeLessThanOrEqual(8 * 1024 ** 2);
  expect(count).toBeLessThan(20_000);
});
