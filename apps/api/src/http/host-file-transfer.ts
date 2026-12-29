import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, realpath, rename, stat, unlink } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { isPrivateNetworkAddress } from "@rakazo/contracts/network-host";
import type { Context } from "hono";
import { Hono } from "hono";
import { socketPeer } from "./socket-peer.js";

export const HOST_FILE_TRANSFER_TOKEN_TTL_MS = 5 * 60_000;
export const HOST_FILE_TRANSFER_MAX_STREAM_BYTES = 256 * 1024 * 1024;

export type HostFileTransferDirection = "upload" | "download";

export interface HostFileTransferClaims {
  botId: string;
  runId: string;
  direction: HostFileTransferDirection;
  /** Path relative to or inside the configured transfer root. */
  path: string;
  exp: number;
  nonce: string;
  sha256?: string;
}

export interface HostFileTransferAuditEvent {
  botId: string;
  runId: string;
  direction: HostFileTransferDirection;
  path: string;
  bytes: number;
  sha256?: string;
  result: "ok" | "error";
  reason?: string;
}

export interface HostFileTransferRoutesOptions {
  secret: string;
  rootDir: string;
  maxStreamBytes?: number;
  now?: () => number;
  onAudit?: (event: HostFileTransferAuditEvent) => void;
}

/** Derives a dedicated HMAC key for host file transfer tokens from `ENCRYPTION_KEY`. */
export function hostFileTransferSecret(encryptionKey: string): string {
  return createHmac("sha256", encryptionKey).update("rakazo:host-file-transfer:v1").digest("hex");
}

function signPayload(secret: string, payloadB64: string): string {
  return createHmac("sha256", secret).update(payloadB64).digest("base64url");
}

/** Mints a short-lived, HMAC-signed transfer token for one streaming upload or download. */
export function mintHostFileTransferToken(
  secret: string,
  input: {
    botId: string;
    runId: string;
    direction: HostFileTransferDirection;
    path: string;
    ttlMs?: number;
    sha256?: string;
  },
  now = Date.now(),
): string {
  const claims: HostFileTransferClaims = {
    botId: input.botId,
    runId: input.runId,
    direction: input.direction,
    path: input.path,
    exp: now + (input.ttlMs ?? HOST_FILE_TRANSFER_TOKEN_TTL_MS),
    nonce: randomBytes(16).toString("base64url"),
    ...(input.sha256 ? { sha256: input.sha256.toLowerCase() } : {}),
  };
  const payloadB64 = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  return `${payloadB64}.${signPayload(secret, payloadB64)}`;
}

/** Verifies signature, expiry, and structure of a host file transfer token. */
export function verifyHostFileTransferToken(
  secret: string,
  token: string,
  now = Date.now(),
): { ok: true; claims: HostFileTransferClaims } | { ok: false; reason: string } {
  const dot = token.indexOf(".");
  if (dot <= 0 || dot !== token.lastIndexOf(".")) {
    return { ok: false, reason: "malformed_token" };
  }
  const payloadB64 = token.slice(0, dot);
  const suppliedSig = token.slice(dot + 1);
  const expectedSig = signPayload(secret, payloadB64);
  const a = Buffer.from(expectedSig, "utf8");
  const b = Buffer.from(suppliedSig, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, reason: "invalid_signature" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
  } catch {
    return { ok: false, reason: "invalid_payload" };
  }
  if (!parsed || typeof parsed !== "object") {
    return { ok: false, reason: "invalid_payload" };
  }
  const raw = parsed as Record<string, unknown>;
  if (
    typeof raw.botId !== "string" ||
    !raw.botId ||
    typeof raw.runId !== "string" ||
    !raw.runId ||
    (raw.direction !== "upload" && raw.direction !== "download") ||
    typeof raw.path !== "string" ||
    !raw.path ||
    raw.path.includes("\0") ||
    typeof raw.exp !== "number" ||
    !Number.isFinite(raw.exp) ||
    typeof raw.nonce !== "string" ||
    !raw.nonce
  ) {
    return { ok: false, reason: "invalid_claims" };
  }
  if (raw.exp <= now) {
    return { ok: false, reason: "expired_token" };
  }
  if (
    raw.sha256 !== undefined &&
    (typeof raw.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(raw.sha256))
  ) {
    return { ok: false, reason: "invalid_checksum_claim" };
  }
  return {
    ok: true,
    claims: {
      botId: raw.botId,
      runId: raw.runId,
      direction: raw.direction,
      path: raw.path,
      exp: raw.exp,
      nonce: raw.nonce,
      ...(typeof raw.sha256 === "string" ? { sha256: raw.sha256.toLowerCase() } : {}),
    },
  };
}

/** Tracks consumed single-use nonces until their token expires. */
export class HostFileTransferNonceStore {
  private readonly used = new Map<string, number>();

  claim(nonce: string, exp: number, now = Date.now()): boolean {
    for (const [key, expiresAt] of this.used) {
      if (expiresAt <= now) this.used.delete(key);
    }
    if (this.used.has(nonce)) return false;
    this.used.set(nonce, exp);
    return true;
  }
}

/** Resolves a requested path strictly within `rootDir`, refusing traversal and symlink escapes. */
export async function resolveHostTransferPath(
  rootDir: string,
  requestedPath: string,
): Promise<string | null> {
  if (!requestedPath || requestedPath.includes("\0")) return null;
  const canonicalRoot = await realpath(rootDir);
  const candidate = isAbsolute(requestedPath)
    ? resolve(requestedPath)
    : resolve(canonicalRoot, requestedPath);
  const rel = relative(canonicalRoot, candidate);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;

  // Walk up to the nearest existing parent to catch symlink escapes on uploads.
  let probe = candidate;
  for (;;) {
    try {
      const resolved = await realpath(probe);
      const check = relative(canonicalRoot, resolved);
      if (check.startsWith("..") || isAbsolute(check)) return null;
      return candidate;
    } catch {
      const parent = dirname(probe);
      if (parent === probe) return null;
      probe = parent;
    }
  }
}

/** Parses a single HTTP `Range: bytes=...` header. Returns `null` when unsatisfiable. */
export function parseByteRange(
  header: string,
  totalBytes: number,
): { start: number; end: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || totalBytes <= 0) return null;
  const startRaw = match[1];
  const endRaw = match[2];
  if (!startRaw && !endRaw) return null;

  if (!startRaw) {
    const suffix = Number(endRaw);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null;
    return { start: Math.max(0, totalBytes - suffix), end: totalBytes - 1 };
  }
  const start = Number(startRaw);
  const end = endRaw ? Number(endRaw) : totalBytes - 1;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    start >= totalBytes ||
    end < start
  ) {
    return null;
  }
  return { start, end: Math.min(end, totalBytes - 1) };
}

function unmapped(address: string): string {
  return address.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, "");
}

function isInternalCaller(c: Context): boolean {
  if (c.req.header("x-forwarded-for") || c.req.header("forwarded")) return false;
  const peer = socketPeer(c);
  if (peer !== undefined && !isPrivateNetworkAddress(unmapped(peer))) return false;
  return true;
}

/**
 * Mounts internal streaming file transfer routes:
 * - `PUT /internal/host-files/:token`: requires `Content-Length`, streams raw bytes to a temp
 *   file next to the destination, verifies SHA-256 when provided, and atomically renames.
 * - `GET /internal/host-files/:token`: streams raw bytes with `Accept-Ranges: bytes` and honors
 *   single-range `Range` requests (`206 Partial Content`).
 */
export function hostFileTransferRoutes(options: HostFileTransferRoutesOptions) {
  const app = new Hono();
  const maxStreamBytes = options.maxStreamBytes ?? HOST_FILE_TRANSFER_MAX_STREAM_BYTES;
  const readNow = options.now ?? Date.now;
  const nonces = new HostFileTransferNonceStore();
  const audit = (event: HostFileTransferAuditEvent) => {
    options.onAudit?.(event);
  };

  app.put("/internal/host-files/:token", async (c) => {
    if (!isInternalCaller(c)) return c.notFound();
    const verified = verifyHostFileTransferToken(options.secret, c.req.param("token"), readNow());
    if (!verified.ok) return c.json({ error: verified.reason }, 401);
    const { claims } = verified;
    if (claims.direction !== "upload") return c.json({ error: "wrong_direction" }, 403);
    if (!nonces.claim(claims.nonce, claims.exp, readNow())) {
      return c.json({ error: "token_already_used" }, 409);
    }

    const contentLengthHeader = c.req.header("content-length");
    if (!contentLengthHeader || !/^\d+$/.test(contentLengthHeader)) {
      audit({ ...claims, bytes: 0, result: "error", reason: "content_length_required" });
      return c.json({ error: "content_length_required" }, 411);
    }
    const contentLength = Number(contentLengthHeader);
    if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
      audit({ ...claims, bytes: 0, result: "error", reason: "invalid_content_length" });
      return c.json({ error: "invalid_content_length" }, 400);
    }
    if (contentLength > maxStreamBytes) {
      audit({ ...claims, bytes: contentLength, result: "error", reason: "file_too_large" });
      return c.json({ error: "file_too_large" }, 413);
    }

    const destination = await resolveHostTransferPath(options.rootDir, claims.path);
    if (!destination) {
      audit({ ...claims, bytes: 0, result: "error", reason: "invalid_path" });
      return c.json({ error: "invalid_path" }, 400);
    }

    const expectedSha =
      claims.sha256 ?? c.req.header("x-content-sha256")?.trim().toLowerCase() ?? undefined;
    if (expectedSha && !/^[0-9a-f]{64}$/.test(expectedSha)) {
      audit({ ...claims, bytes: 0, result: "error", reason: "invalid_checksum_header" });
      return c.json({ error: "invalid_checksum_header" }, 400);
    }

    await mkdir(dirname(destination), { recursive: true });
    const tempPath = `${destination}.tmp-${randomBytes(8).toString("hex")}`;
    const hasher = createHash("sha256");
    let received = 0;

    try {
      const body = c.req.raw.body;
      const writer = createWriteStream(tempPath, { flags: "wx", mode: 0o600 });
      if (body) {
        const reader = Readable.fromWeb(
          body as import("node:stream/web").ReadableStream<Uint8Array>,
        );
        reader.on("data", (chunk: Buffer) => {
          received += chunk.byteLength;
          hasher.update(chunk);
        });
        await pipeline(reader, writer);
      } else {
        await new Promise<void>((resolveWrite, rejectWrite) => {
          writer.on("error", rejectWrite);
          writer.end(() => resolveWrite());
        });
      }

      if (received !== contentLength) {
        await unlink(tempPath).catch(() => undefined);
        audit({ ...claims, bytes: received, result: "error", reason: "length_mismatch" });
        return c.json({ error: "length_mismatch" }, 400);
      }

      const actualSha = hasher.digest("hex");
      if (expectedSha && actualSha !== expectedSha) {
        await unlink(tempPath).catch(() => undefined);
        audit({
          ...claims,
          bytes: received,
          sha256: actualSha,
          result: "error",
          reason: "checksum_mismatch",
        });
        return c.json({ error: "checksum_mismatch" }, 422);
      }

      await rename(tempPath, destination);
      audit({ ...claims, bytes: received, sha256: actualSha, result: "ok" });
      return c.json({ ok: true, bytes: received, sha256: actualSha });
    } catch (error) {
      await unlink(tempPath).catch(() => undefined);
      audit({
        ...claims,
        bytes: received,
        result: "error",
        reason: error instanceof Error ? error.message : "write_failed",
      });
      return c.json({ error: "write_failed" }, 500);
    }
  });

  app.get("/internal/host-files/:token", async (c) => {
    if (!isInternalCaller(c)) return c.notFound();
    const verified = verifyHostFileTransferToken(options.secret, c.req.param("token"), readNow());
    if (!verified.ok) return c.json({ error: verified.reason }, 401);
    const { claims } = verified;
    if (claims.direction !== "download") return c.json({ error: "wrong_direction" }, 403);

    const filePath = await resolveHostTransferPath(options.rootDir, claims.path);
    if (!filePath) {
      audit({ ...claims, bytes: 0, result: "error", reason: "invalid_path" });
      return c.json({ error: "invalid_path" }, 400);
    }

    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(filePath);
    } catch {
      audit({ ...claims, bytes: 0, result: "error", reason: "not_found" });
      return c.json({ error: "not_found" }, 404);
    }
    if (!info.isFile()) {
      audit({ ...claims, bytes: 0, result: "error", reason: "not_a_file" });
      return c.json({ error: "not_a_file" }, 400);
    }

    const rangeHeader = c.req.header("range");
    if (rangeHeader) {
      const range = parseByteRange(rangeHeader, info.size);
      if (!range) {
        return c.body(null, 416, {
          "content-range": `bytes */${info.size}`,
          "accept-ranges": "bytes",
        });
      }
      const length = range.end - range.start + 1;
      const stream = Readable.toWeb(
        createReadStream(filePath, { start: range.start, end: range.end }),
      ) as ReadableStream<Uint8Array>;
      audit({ ...claims, bytes: length, result: "ok" });
      return c.body(stream, 206, {
        "content-type": "application/octet-stream",
        "accept-ranges": "bytes",
        "content-length": String(length),
        "content-range": `bytes ${range.start}-${range.end}/${info.size}`,
      });
    }

    const stream = Readable.toWeb(createReadStream(filePath)) as ReadableStream<Uint8Array>;
    audit({ ...claims, bytes: info.size, result: "ok" });
    return c.body(stream, 200, {
      "content-type": "application/octet-stream",
      "accept-ranges": "bytes",
      "content-length": String(info.size),
    });
  });

  return app;
}
