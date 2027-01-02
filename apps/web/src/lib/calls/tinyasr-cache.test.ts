import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { sha256Hex, verifyAndGunzipTinyAsr } from "./tinyasr-cache";

function gzipBuffer(input: Uint8Array): ArrayBuffer {
  const compressed = gzipSync(input);
  const copy = new Uint8Array(compressed.byteLength);
  copy.set(compressed);
  return copy.buffer;
}

describe("verifyAndGunzipTinyAsr", () => {
  it("verifies SHA-256 and decompresses valid gzipped model bytes within budget", async () => {
    const payload = new TextEncoder().encode("tinyasr-model-payload");
    const compressed = gzipBuffer(payload);
    const expectedSha256 = await sha256Hex(compressed);

    const out = await verifyAndGunzipTinyAsr(compressed, {
      file: "silero_vad.onnx",
      expectedSha256,
      maxDecompressedBytes: payload.byteLength + 16,
    });

    expect(new Uint8Array(out)).toEqual(payload);
  });

  it("rejects downloads whose SHA-256 digest does not match", async () => {
    const payload = new TextEncoder().encode("tampered-model");
    const compressed = gzipBuffer(payload);

    await expect(
      verifyAndGunzipTinyAsr(compressed, {
        file: "en-ru-uk.tzf",
        expectedSha256: "0".repeat(64),
        maxDecompressedBytes: 1024,
      }),
    ).rejects.toThrow("TinyASR model integrity check failed for en-ru-uk.tzf.");
  });

  it("rejects gzip streams whose decompressed output exceeds maxDecompressedBytes", async () => {
    // Highly compressible payload (64 KiB of zeroes -> ~100 bytes gzipped) simulates a gzip bomb.
    const payload = new Uint8Array(64 * 1024);
    const compressed = gzipBuffer(payload);
    const expectedSha256 = await sha256Hex(compressed);

    await expect(
      verifyAndGunzipTinyAsr(compressed, {
        file: "en-ru-uk.tzf",
        expectedSha256,
        maxDecompressedBytes: 1024,
      }),
    ).rejects.toThrow("Decompressed TinyASR model en-ru-uk.tzf exceeds size limit.");
  });
});
