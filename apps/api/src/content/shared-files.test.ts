import type { ArtifactStore } from "@rakazo/adapter-kit";
import { FILE_SHARE_PATH_PREFIX } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import type { PrismaClient } from "@rakazo/db";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { mountSharedFiles } from "./shared-files.js";

const TOKEN = "A".repeat(43);

describe("mountSharedFiles", () => {
  it("caps in-flight download bytes with 503 and releases capacity on completion or failure", async () => {
    const entered = deferred<void>();
    let nextBytes: Promise<Uint8Array> = Promise.resolve(new Uint8Array([1, 2, 3, 4]));
    const app = new Hono();
    mountSharedFiles(
      app,
      {
        prisma: {
          artifactShare: {
            findUnique: async () => ({ rootArtifactId: "root-1", secretId: "secret-1" }),
          },
          artifact: {
            findFirst: async () => ({
              id: "art-1",
              spaceId: "space-1",
              userId: "user-1",
              botId: null,
              name: "report.bin",
              mimeType: "application/octet-stream",
              size: 60,
              storageKey: "key-1",
            }),
          },
        } as unknown as PrismaClient,
        artifacts: {
          get: async () => {
            entered.resolve();
            return nextBytes;
          },
        } as unknown as ArtifactStore,
      },
      () => "198.51.100.10",
      { maxInFlightBytes: 100 },
    );

    const firstDeferred = deferred<Uint8Array>();
    nextBytes = firstDeferred.promise;
    const firstPromise = app.request(`${FILE_SHARE_PATH_PREFIX}${TOKEN}`);
    await entered.promise;

    const busy = await app.request(`${FILE_SHARE_PATH_PREFIX}${TOKEN}`);
    expect(busy.status).toBe(503);
    expect(busy.headers.get("retry-after")).toBe("5");
    expect(busy.headers.get("cache-control")).toBe("no-store");

    firstDeferred.reject(new Error("storage unavailable"));
    const failed = await firstPromise;
    expect(failed.status).toBe(404);

    // Capacity was released on failure, so another download can start. It stays reserved until
    // that response is read, so a paused client still counts against the cap.
    nextBytes = Promise.resolve(new Uint8Array([9, 8, 7]));
    const recovered = await app.request(`${FILE_SHARE_PATH_PREFIX}${TOKEN}`);
    expect(recovered.status).toBe(200);
    const held = await app.request(`${FILE_SHARE_PATH_PREFIX}${TOKEN}`);
    expect(held.status).toBe(503);
    expect(await recovered.arrayBuffer()).toEqual(new Uint8Array([9, 8, 7]).buffer);
    const after = await app.request(`${FILE_SHARE_PATH_PREFIX}${TOKEN}`);
    expect(after.status).toBe(200);
    expect(await after.arrayBuffer()).toEqual(new Uint8Array([9, 8, 7]).buffer);
  });
});
