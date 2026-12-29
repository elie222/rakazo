import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  hostFileTransferRoutes,
  hostFileTransferSecret,
  mintHostFileTransferToken,
  parseByteRange,
  resolveHostTransferPath,
  verifyHostFileTransferToken,
} from "./host-file-transfer.js";

const secret = hostFileTransferSecret("test-encryption-key");
const tempDirs: string[] = [];

async function makeRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "rakazo-host-transfer-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("host file transfer helpers", () => {
  it("mints, verifies, and rejects expired or tampered tokens", () => {
    const now = 1_700_000_000_000;
    const token = mintHostFileTransferToken(
      secret,
      {
        botId: "bot-1",
        runId: "run-1",
        direction: "upload",
        path: "exports/recording.mp4",
        ttlMs: 10_000,
      },
      now,
    );

    expect(verifyHostFileTransferToken(secret, token, now + 5_000).ok).toBe(true);
    expect(verifyHostFileTransferToken(secret, token, now + 10_000)).toEqual({
      ok: false,
      reason: "expired_token",
    });
    expect(verifyHostFileTransferToken(secret, `${token}x`, now + 1_000)).toEqual({
      ok: false,
      reason: "invalid_signature",
    });
  });

  it("refuses path traversal outside the transfer root", async () => {
    const root = await makeRoot();
    expect(await resolveHostTransferPath(root, "../escape.bin")).toBeNull();
    expect(await resolveHostTransferPath(root, "/etc/passwd")).toBeNull();
    expect(await resolveHostTransferPath(root, "ok/file.bin")).toContain("ok/file.bin");
  });

  it("parses valid and unsatisfiable byte ranges", () => {
    expect(parseByteRange("bytes=0-9", 100)).toEqual({ start: 0, end: 9 });
    expect(parseByteRange("bytes=90-", 100)).toEqual({ start: 90, end: 99 });
    expect(parseByteRange("bytes=-10", 100)).toEqual({ start: 90, end: 99 });
    expect(parseByteRange("bytes=100-110", 100)).toBeNull();
    expect(parseByteRange("bytes=20-10", 100)).toBeNull();
  });
});

describe("hostFileTransferRoutes", () => {
  it("streams a >8 MB file round trip and honors Range downloads", async () => {
    const root = await makeRoot();
    const onAudit = vi.fn();
    const app = hostFileTransferRoutes({ secret, rootDir: root, onAudit });

    const data = Buffer.alloc(9 * 1024 * 1024, 0x61);
    const sha256 = createHash("sha256").update(data).digest("hex");

    const uploadToken = mintHostFileTransferToken(secret, {
      botId: "bot-1",
      runId: "run-1",
      direction: "upload",
      path: "videos/demo.bin",
      sha256,
    });
    const putRes = await app.request(`/internal/host-files/${uploadToken}`, {
      method: "PUT",
      headers: { "content-length": String(data.byteLength) },
      body: data,
    });
    expect(putRes.status).toBe(200);
    expect(await putRes.json()).toEqual({ ok: true, bytes: data.byteLength, sha256 });

    // Replaying a single-use upload token is refused.
    const replayRes = await app.request(`/internal/host-files/${uploadToken}`, {
      method: "PUT",
      headers: { "content-length": String(data.byteLength) },
      body: data,
    });
    expect(replayRes.status).toBe(409);

    const downloadToken = mintHostFileTransferToken(secret, {
      botId: "bot-1",
      runId: "run-1",
      direction: "download",
      path: "videos/demo.bin",
    });
    const rangeRes = await app.request(`/internal/host-files/${downloadToken}`, {
      method: "GET",
      headers: { range: "bytes=1024-2047" },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("accept-ranges")).toBe("bytes");
    expect(rangeRes.headers.get("content-range")).toBe(`bytes 1024-2047/${data.byteLength}`);
    const slice = Buffer.from(await rangeRes.arrayBuffer());
    expect(slice.byteLength).toBe(1024);

    const fullRes = await app.request(`/internal/host-files/${downloadToken}`, {
      method: "GET",
    });
    expect(fullRes.status).toBe(200);
    expect(Buffer.from(await fullRes.arrayBuffer()).byteLength).toBe(data.byteLength);
    expect(onAudit).toHaveBeenCalled();
  });

  it("rejects checksum mismatch and removes the temp file", async () => {
    const root = await makeRoot();
    const app = hostFileTransferRoutes({ secret, rootDir: root });
    const data = Buffer.from("hello world");
    const uploadToken = mintHostFileTransferToken(secret, {
      botId: "bot-1",
      runId: "run-1",
      direction: "upload",
      path: "bad.bin",
      sha256: "0".repeat(64),
    });

    const res = await app.request(`/internal/host-files/${uploadToken}`, {
      method: "PUT",
      headers: { "content-length": String(data.byteLength) },
      body: data,
    });
    expect(res.status).toBe(422);
    expect(await readdir(root)).toEqual([]);
  });

  it("refuses proxy-forwarded requests with 404", async () => {
    const root = await makeRoot();
    const app = hostFileTransferRoutes({ secret, rootDir: root });
    const token = mintHostFileTransferToken(secret, {
      botId: "bot-1",
      runId: "run-1",
      direction: "download",
      path: "secret.bin",
    });

    const res = await app.request(`/internal/host-files/${token}`, {
      headers: { "x-forwarded-for": "203.0.113.10" },
    });
    expect(res.status).toBe(404);
  });
});
