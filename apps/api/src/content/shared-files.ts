import type { ArtifactStore } from "@rakazo/adapter-kit";
import { createAdapterContext } from "@rakazo/adapter-kit";
import { readSharedFile } from "@rakazo/adapters";
import { FILE_SHARE_PATH_PREFIX } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { Context, Hono } from "hono";
import { throttleKey, windowCounter } from "../http/window-counter.js";
import { sharedFileHeaders } from "./file-download.js";
import { mountSharedPages } from "./shared-pages.js";

const MINUTE_MS = 60_000;
const DOWNLOADS_PER_IP_PER_MINUTE = 60;
const MAX_IN_FLIGHT_SHARED_BYTES = 128 * 1024 * 1024;

const REFUSAL_HEADERS = {
  "cache-control": "no-store",
  "x-robots-tag": "noindex, nofollow",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

/**
 * Anyone with a file's link downloads its newest version here, signed out. Every token that does
 * not open a shared file gets the same 404, and the bytes always leave as an attachment.
 */
export function mountSharedFiles(
  app: Hono,
  deps: { prisma: PrismaClient; artifacts: ArtifactStore },
  clientIp: (c: Context) => string | undefined,
  options?: { maxInFlightBytes?: number },
) {
  const reads = windowCounter(MINUTE_MS);
  const maxInFlightBytes = options?.maxInFlightBytes ?? MAX_IN_FLIGHT_SHARED_BYTES;
  let inFlightBytes = 0;
  const serve = async (c: Context) => {
    if (reads(throttleKey(clientIp(c))) > DOWNLOADS_PER_IP_PER_MINUTE) {
      return c.json({ error: "Too many requests" }, 429, {
        ...REFUSAL_HEADERS,
        "retry-after": "60",
      });
    }
    const file = await readSharedFile(deps.prisma, c.req.param("token") ?? "");
    if (!file) return c.json({ error: "Not found" }, 404, REFUSAL_HEADERS);
    const reserve = Math.max(0, file.size);
    if (inFlightBytes > 0 && inFlightBytes + reserve > maxInFlightBytes) {
      return c.json({ error: "Too many concurrent downloads" }, 503, {
        ...REFUSAL_HEADERS,
        "retry-after": "5",
      });
    }
    inFlightBytes += reserve;
    let bytes: Uint8Array;
    try {
      bytes = await deps.artifacts.get(
        file.storageKey,
        createAdapterContext(file, file.botId ?? file.id, `file-share:${file.id}`),
      );
    } catch (error) {
      inFlightBytes = Math.max(0, inFlightBytes - reserve);
      getLogger().error("shared file read", error);
      return c.json({ error: "Not found" }, 404, REFUSAL_HEADERS);
    }
    // Count the bytes until the client finishes reading or drops the download. Releasing when
    // storage returns would let slow responses pile up after the cap had already moved on.
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      inFlightBytes = Math.max(0, inFlightBytes - reserve);
    };
    let queued = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!queued) {
          queued = true;
          controller.enqueue(bytes);
          return;
        }
        controller.close();
        release();
      },
      cancel() {
        release();
      },
    });
    c.req.raw.signal.addEventListener("abort", release, { once: true });
    return c.body(body, 200, sharedFileHeaders({ name: file.name, size: bytes.byteLength }));
  };
  // The file name after the token only labels the link.
  app.get(`${FILE_SHARE_PATH_PREFIX}:token`, serve);
  app.get(`${FILE_SHARE_PATH_PREFIX}:token/:name`, serve);
}

/** Signed-out page and file links. */
export function mountPublicLinks(
  app: Hono,
  deps: { prisma: PrismaClient; artifacts: ArtifactStore },
  clientIp: (c: Context) => string | undefined,
) {
  mountSharedPages(app, deps, clientIp);
  mountSharedFiles(app, deps, clientIp);
}
