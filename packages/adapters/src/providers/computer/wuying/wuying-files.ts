import { createHash, randomUUID } from "node:crypto";
import { SandboxUnresponsiveError } from "@rakazo/adapter-kit";
import { bestEffort } from "@rakazo/logging";
import type { WuyingDesktopTools } from "./wuying-mcp.js";
import type { WuyingPlatform } from "./wuying-platform.js";

/**
 * Bytes per gateway write. The gateway refuses arguments much past 250 KiB ("request complexity/size
 * budget"), so a larger file goes in pieces of this size.
 */
const WRITE_CHUNK_BYTES = 192 * 1024;
/** Pieces sent at once. Each is its own file, so they need no order. */
const WRITE_PARALLEL = 4;
/** Runs at most `limit` of the tasks given to it at once; the rest wait their turn. */
export function lanes(limit: number) {
  let free = limit;
  const waiting = new Set<() => void>();
  return async <T>(signal: AbortSignal, task: () => Promise<T>): Promise<T> => {
    signal.throwIfAborted();
    if (free > 0) free -= 1;
    else {
      await new Promise<void>((resolve, reject) => {
        const resume = () => {
          signal.removeEventListener("abort", cancel);
          resolve();
        };
        const cancel = () => {
          waiting.delete(resume);
          reject(signal.reason);
        };
        waiting.add(resume);
        signal.addEventListener("abort", cancel, { once: true });
      });
    }
    try {
      signal.throwIfAborted();
      return await task();
    } finally {
      const next = waiting.values().next().value;
      if (next) {
        waiting.delete(next);
        next();
      } else free += 1;
    }
  };
}

function sha256(content: Uint8Array) {
  return createHash("sha256").update(content).digest("hex");
}

/** Writes small files in one call and larger ones in pieces joined on the computer. */
export async function writeBytes(
  tools: WuyingDesktopTools,
  desktop: WuyingPlatform,
  script: (text: string, signal: AbortSignal) => Promise<unknown>,
  target: string,
  content: Uint8Array,
  signal: AbortSignal,
) {
  const write = (path: string, bytes: Uint8Array) =>
    tools.call(
      "fs_write",
      { path, data: Buffer.from(bytes).toString("base64"), encoding: "base64", overwrite: true },
      signal,
    );
  if (content.byteLength <= WRITE_CHUNK_BYTES) {
    await write(target, content);
    return;
  }

  const count = Math.ceil(content.byteLength / WRITE_CHUNK_BYTES);
  // Its own names, so two writes of one file never join or remove each other's pieces.
  const stem = `${target}.${randomUUID().slice(0, 8)}`;
  let next = 0;
  let failed = false;
  const send = async () => {
    while (!failed && next < count) {
      const index = next++;
      const path = `${stem}.part${index}`;
      const bytes = content.subarray(index * WRITE_CHUNK_BYTES, (index + 1) * WRITE_CHUNK_BYTES);
      try {
        await write(path, bytes).catch((error: unknown) => {
          // Only this write reads the piece, so one the gateway dropped is safe to send again.
          if (!(error instanceof SandboxUnresponsiveError) || signal.aborted) throw error;
          return write(path, bytes);
        });
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  try {
    const sent = await Promise.allSettled(
      Array.from({ length: Math.min(WRITE_PARALLEL, count) }, send),
    );
    const refused = sent.find((result) => result.status === "rejected");
    if (refused) throw refused.reason;
    // Joined beside the target and checked whole before it replaces what was there.
    await script(desktop.joinPieces(stem, count, sha256(content), target), signal);
  } finally {
    await bestEffort(
      "remove upload pieces",
      script(desktop.removePieces(stem, count), AbortSignal.timeout(30_000)),
    );
  }
}
