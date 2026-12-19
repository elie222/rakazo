import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { expect, it } from "vitest";
import { compressHome, decodeHome } from "./home-blocks.js";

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
