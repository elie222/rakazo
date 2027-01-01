import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalArtifactStore } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CHUNKED_UPLOAD_INIT_RATE_LIMIT,
  CHUNKED_UPLOAD_PART_RATE_LIMIT,
  sweepExpiredArtifactUploadParts,
} from "./artifact-chunked-uploads.js";
import { mountArtifactHttpRoutes } from "./artifact-routes.js";

const ARTIFACT_HTTP_PATH = "/api/artifacts";

const actor: Actor = {
  spaceId: "space-1",
  userId: "user-1",
  email: "owner@example.test",
  isDeploymentOwner: true,
};

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length) {
    await rm(dirs.pop()!, { recursive: true, force: true });
  }
});

function createHarness(maxUploadSizeBytes = 64) {
  const rows: Array<{
    id: string;
    spaceId: string;
    userId: string;
    botId: string | null;
    groupId: string | null;
    runId: string | null;
    name: string;
    description: string | null;
    mimeType: string;
    size: number;
    hash: string;
    storageKey: string;
    rootArtifactId: string | null;
    version: number;
    standalone: boolean;
    clientNonce: string | null;
    createdAt: Date;
  }> = [];

  const uploadPartRows: Array<{
    id: string;
    uploadId: string;
    spaceId: string;
    userId: string;
    partNumber: number;
    storageKey: string;
    size: number;
    expiresAt: Date;
    createdAt: Date;
  }> = [];

  const matchesUploadPartWhere = (
    row: (typeof uploadPartRows)[number],
    where: Record<string, unknown>,
  ): boolean => {
    if (where.uploadId && row.uploadId !== where.uploadId) return false;
    if (where.spaceId && row.spaceId !== where.spaceId) return false;
    if (where.userId && row.userId !== where.userId) return false;
    if (
      where.id &&
      typeof where.id === "object" &&
      "in" in where.id &&
      Array.isArray((where.id as { in: string[] }).in)
    ) {
      if (!(where.id as { in: string[] }).in.includes(row.id)) return false;
    }
    if (
      where.storageKey &&
      typeof where.storageKey === "object" &&
      "notIn" in where.storageKey &&
      Array.isArray((where.storageKey as { notIn: string[] }).notIn)
    ) {
      if ((where.storageKey as { notIn: string[] }).notIn.includes(row.storageKey)) return false;
    }
    if (
      where.expiresAt &&
      typeof where.expiresAt === "object" &&
      "lt" in where.expiresAt &&
      (where.expiresAt as { lt: Date }).lt instanceof Date
    ) {
      if (!(row.expiresAt < (where.expiresAt as { lt: Date }).lt)) return false;
    }
    return true;
  };

  const prisma = {
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(prisma),
    $queryRaw: vi.fn().mockResolvedValue([]),
    $executeRaw: vi.fn().mockResolvedValue(1),
    space: { findUnique: vi.fn().mockResolvedValue({}) },
    spaceMember: {
      findUnique: vi.fn().mockResolvedValue({ userId: actor.userId }),
      count: vi.fn().mockResolvedValue(2),
    },
    thread: {
      findFirst: vi.fn().mockResolvedValue(null),
      findUnique: vi.fn().mockResolvedValue({ memberUserId: null }),
      findMany: vi.fn().mockResolvedValue([{ id: "thread-1", memberBotId: "bot-1" }]),
      findUniqueOrThrow: vi.fn().mockResolvedValue({ id: "thread-1", memberUserId: actor.userId }),
    },
    bot: {
      findFirst: vi.fn(async ({ where }: { where: { id?: string; spaceId?: string } }) =>
        where.id === "bot-1" && where.spaceId === "space-1"
          ? { id: "bot-1", spaceId: "space-1", thread: { id: "thread-1" } }
          : null,
      ),
    },
    artifact: {
      findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        return (
          rows.find((row) => {
            if (where.id && row.id !== where.id) return false;
            if (where.spaceId && row.spaceId !== where.spaceId) return false;
            if (where.userId && row.userId !== where.userId) return false;
            if (where.clientNonce && row.clientNonce !== where.clientNonce) return false;
            if ("botId" in where && where.botId !== undefined && row.botId !== where.botId)
              return false;
            if ("groupId" in where && row.groupId !== where.groupId) return false;
            if (where.name && row.name !== where.name) return false;
            return true;
          }) ?? null
        );
      }),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const created = {
          id: `art-${rows.length + 1}`,
          spaceId: String(data.spaceId),
          userId: String(data.userId),
          botId: (data.botId as string | null) ?? null,
          groupId: (data.groupId as string | null) ?? null,
          runId: null,
          name: String(data.name),
          description: (data.description as string | null) ?? null,
          mimeType: String(data.mimeType),
          size: Number(data.size),
          hash: String(data.hash),
          storageKey: String(data.storageKey),
          rootArtifactId: (data.rootArtifactId as string | null) ?? null,
          version: Number(data.version ?? 1),
          standalone: Boolean(data.standalone),
          clientNonce: (data.clientNonce as string | null) ?? null,
          createdAt: new Date("2026-12-06T00:00:00.000Z"),
        };
        rows.push(created);
        return created;
      }),
    },
    artifactUploadPart: {
      findUnique: vi.fn(
        async ({
          where,
        }: {
          where: { uploadId_partNumber: { uploadId: string; partNumber: number } };
        }) => {
          const found = uploadPartRows.find(
            (row) =>
              row.uploadId === where.uploadId_partNumber.uploadId &&
              row.partNumber === where.uploadId_partNumber.partNumber,
          );
          return found ? { ...found } : null;
        },
      ),
      upsert: vi.fn(
        async ({
          where,
          create,
          update,
        }: {
          where: { uploadId_partNumber: { uploadId: string; partNumber: number } };
          create: Record<string, unknown>;
          update: Record<string, unknown>;
        }) => {
          const existing = uploadPartRows.find(
            (row) =>
              row.uploadId === where.uploadId_partNumber.uploadId &&
              row.partNumber === where.uploadId_partNumber.partNumber,
          );
          if (existing) {
            existing.storageKey = String(update.storageKey);
            existing.size = Number(update.size);
            existing.expiresAt = update.expiresAt as Date;
            return existing;
          }
          const created = {
            id: `part-${uploadPartRows.length + 1}`,
            uploadId: String(create.uploadId),
            spaceId: String(create.spaceId),
            userId: String(create.userId),
            partNumber: Number(create.partNumber),
            storageKey: String(create.storageKey),
            size: Number(create.size),
            expiresAt: create.expiresAt as Date,
            createdAt: new Date("2026-12-06T00:00:00.000Z"),
          };
          uploadPartRows.push(created);
          return created;
        },
      ),
      findMany: vi.fn(
        async ({ where = {}, take }: { where?: Record<string, unknown>; take?: number }) => {
          const matched = uploadPartRows.filter((row) => matchesUploadPartWhere(row, where));
          return take ? matched.slice(0, take) : matched;
        },
      ),
      deleteMany: vi.fn(async ({ where = {} }: { where?: Record<string, unknown> }) => {
        let count = 0;
        for (let i = uploadPartRows.length - 1; i >= 0; i -= 1) {
          if (matchesUploadPartWhere(uploadPartRows[i]!, where)) {
            uploadPartRows.splice(i, 1);
            count += 1;
          }
        }
        return { count };
      }),
    },
  } as unknown as PrismaClient;

  const publishSpaceChange = vi.fn().mockResolvedValue(undefined);
  const setup = async (signedIn = true) => {
    const root = await mkdtemp(path.join(tmpdir(), "rakazo-artifact-http-"));
    dirs.push(root);
    const artifacts = new LocalArtifactStore(root);
    const app = new Hono();
    mountArtifactHttpRoutes(
      app,
      { prisma, artifacts, events: { publishSpaceChange }, env: { maxUploadSizeBytes } } as never,
      async () => (signedIn ? actor : null),
      { webOrigin: "https://app.example.test" } as never,
    );
    return { app, root, artifacts };
  };

  return { rows, uploadPartRows, prisma, publishSpaceChange, setup };
}

describe("artifact streaming HTTP routes", () => {
  it("stores a screen crop only for a chat no one else reads", async () => {
    const { setup, rows, prisma } = createHarness();
    const { app, artifacts } = await setup();
    const stored = vi.spyOn(artifacts, "putStream");
    const upload = () =>
      app.request(
        `${ARTIFACT_HTTP_PATH}?botId=bot-1&expectedThreadId=thread-1&mimeType=image/png&pointSource=1`,
        {
          method: "POST",
          headers: { "content-type": "application/octet-stream", "x-rakazo-file-name": "crop.png" },
          body: "crop",
        },
      );
    expect((await upload()).status).toBe(400);
    expect(stored).not.toHaveBeenCalled();
    vi.mocked(prisma.spaceMember.count).mockResolvedValue(1);
    expect((await upload()).status).toBe(400);
    expect(stored).not.toHaveBeenCalled();
    vi.mocked(prisma.thread.findUnique).mockResolvedValue({ memberUserId: actor.userId } as never);
    vi.mocked(prisma.bot.findFirst).mockResolvedValue({
      id: "bot-1",
      spaceId: actor.spaceId,
      thread: { id: "thread-1" },
      conversationMode: "private",
    } as never);
    vi.mocked(prisma.$queryRaw).mockResolvedValue([{ conversationMode: "private" }]);
    expect((await upload()).status).toBe(200);
    expect(rows[0]?.standalone).toBe(true);
  });

  it("streams upload bytes to storage, computes sha256, and streams downloads with safe headers", async () => {
    const harness = createHarness(1024);
    const { app } = await harness.setup();
    const payload = new TextEncoder().encode("streamed audio bytes");
    const upload = await app.request(
      `${ARTIFACT_HTTP_PATH}?botId=bot-1&mimeType=${encodeURIComponent("audio/mp4")}&clientNonce=nonce-1`,
      {
        method: "POST",
        headers: { "content-type": "application/octet-stream", "x-rakazo-file-name": "memo.m4a" },
        body: payload,
      },
    );
    expect(upload.status).toBe(200);
    const created = (await upload.json()) as { id: string; size: number; mimeType: string };
    expect(created).toMatchObject({ id: "art-1", size: payload.byteLength, mimeType: "audio/mp4" });
    expect(harness.rows[0]?.hash).toBe(createHash("sha256").update(payload).digest("hex"));
    expect(harness.publishSpaceChange).toHaveBeenCalledWith("space-1", "artifacts");

    // Replaying with the same clientNonce returns the existing artifact without storing a second copy.
    const replay = await app.request(
      `${ARTIFACT_HTTP_PATH}?botId=bot-1&mimeType=${encodeURIComponent("audio/mp4")}&clientNonce=nonce-1`,
      {
        method: "POST",
        headers: { "content-type": "application/octet-stream", "x-rakazo-file-name": "memo.m4a" },
        body: payload,
      },
    );
    expect(replay.status).toBe(200);
    expect(created).not.toHaveProperty("replayed");
    expect(await replay.json()).toEqual({ ...created, replayed: true });
    expect(harness.rows).toHaveLength(1);

    const download = await app.request(`${ARTIFACT_HTTP_PATH}/${created.id}?botId=bot-1`);
    expect(download.status).toBe(200);
    expect(download.headers.get("content-type")).toBe("audio/mp4");
    expect(download.headers.get("content-length")).toBe(String(payload.byteLength));
    expect(download.headers.get("x-content-type-options")).toBe("nosniff");
    expect(download.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(download.headers.get("cache-control")).toBe("private, no-cache");
    expect(download.headers.get("vary")).toBe("Cookie, Authorization");
    const etag = download.headers.get("etag");
    expect(etag).toBeTruthy();
    expect(download.headers.get("content-disposition")).toBe("attachment");
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(payload);

    const cached = await app.request(`${ARTIFACT_HTTP_PATH}/${created.id}?botId=bot-1`, {
      headers: { "if-none-match": etag! },
    });
    expect(cached.status).toBe(304);
    expect(cached.headers.get("etag")).toBe(etag);
    expect(cached.headers.get("cache-control")).toBe("private, no-cache");
  });

  it("marks an upload as replayed when a racing retry created the artifact first", async () => {
    const harness = createHarness(1024);
    const { app } = await harness.setup();
    const upload = () =>
      app.request(`${ARTIFACT_HTTP_PATH}?botId=bot-1&mimeType=image/png&clientNonce=nonce-2`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream", "x-rakazo-file-name": "crop.png" },
        body: "crop",
      });
    const created = (await (await upload()).json()) as { id: string };
    vi.mocked(harness.prisma.artifact.findFirst).mockResolvedValueOnce(null);
    expect(await (await upload()).json()).toEqual({ ...created, replayed: true });
    expect(harness.rows).toHaveLength(1);
  });

  it("downloads a file by id alone, as artifacts.getById does, but never uploads without a chat", async () => {
    const harness = createHarness(1024);
    const { app } = await harness.setup();
    const upload = (query: string) =>
      app.request(`${ARTIFACT_HTTP_PATH}?${query}mimeType=text/plain`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream", "x-rakazo-file-name": "a.txt" },
        body: "hi",
      });
    expect((await upload("")).status).toBe(400);
    expect((await upload("botId=bot-1&")).status).toBe(200);

    const download = await app.request(`${ARTIFACT_HTTP_PATH}/art-1`);
    expect(download.status).toBe(200);
    expect(await download.text()).toBe("hi");

    harness.rows[0]!.spaceId = "space-2";
    expect((await app.request(`${ARTIFACT_HTTP_PATH}/art-1`)).status).toBe(404);
    const both = await app.request(`${ARTIFACT_HTTP_PATH}/art-1?botId=bot-1&groupId=group-1`);
    expect(both.status).toBe(400);
  });

  it("enforces auth, content-type, and streaming size limits without leaving partial files", async () => {
    const unauthed = createHarness(32);
    const { app: unauthedApp } = await unauthed.setup(false);
    const res401 = await unauthedApp.request(
      `${ARTIFACT_HTTP_PATH}?botId=bot-1&mimeType=text/plain`,
      {
        method: "POST",
        headers: { "content-type": "application/octet-stream", "x-rakazo-file-name": "memo.m4a" },
        body: "hi",
      },
    );
    expect(res401.status).toBe(401);

    const harness = createHarness(16);
    const { app, root } = await harness.setup(true);
    const wrongType = await app.request(`${ARTIFACT_HTTP_PATH}?botId=bot-1&mimeType=text/plain`, {
      method: "POST",
      headers: { "content-type": "text/plain", "x-rakazo-file-name": "a.txt" },
      body: "hi",
    });
    expect(wrongType.status).toBe(400);

    // Chunked stream without content-length exceeding the 16-byte limit is rejected mid-stream.
    const oversizedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(10));
        controller.enqueue(new Uint8Array(10));
        controller.close();
      },
    });
    const oversized = await app.request(`${ARTIFACT_HTTP_PATH}?botId=bot-1&mimeType=text/plain`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream", "x-rakazo-file-name": "memo.m4a" },
      body: oversizedStream,
      duplex: "half",
    } as RequestInit);
    expect(oversized.status).toBe(400);
    expect(harness.rows).toHaveLength(0);
    const storedFiles = await readdir(path.join(root, "artifacts", "space-1")).catch(() => []);
    expect(storedFiles).toEqual([]);
  });

  it("uploads a multi-part file via /api/artifacts/uploads, verifies receipts, and cleans up staged parts", async () => {
    const harness = createHarness(64);
    const { app, root } = await harness.setup(true);
    const initRes = await app.request(`${ARTIFACT_HTTP_PATH}/uploads`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        botId: "bot-1",
        name: "archive.zip",
        mimeType: "application/zip",
        size: 10,
        chunkSize: 4,
        clientNonce: "nonce-chunked-1",
      }),
    });
    expect(initRes.status).toBe(200);
    const init = (await initRes.json()) as {
      uploadId: string;
      uploadToken: string;
      chunkSize: number;
      partCount: number;
    };
    expect(init.partCount).toBe(3);

    const chunks = ["abcd", "efgh", "ij"];
    const parts: Array<{ partNumber: number; receipt: string }> = [];
    for (let index = 0; index < chunks.length; index += 1) {
      const partNumber = index + 1;
      const partRes = await app.request(
        `${ARTIFACT_HTTP_PATH}/uploads/${init.uploadId}/parts/${partNumber}`,
        {
          method: "PUT",
          headers: {
            "content-type": "application/octet-stream",
            "x-rakazo-upload-token": init.uploadToken,
          },
          body: chunks[index],
        },
      );
      expect(partRes.status).toBe(200);
      const uploaded = (await partRes.json()) as { partNumber: number; receipt: string };
      parts.push({ partNumber: uploaded.partNumber, receipt: uploaded.receipt });
    }

    // Tampered receipt is rejected.
    const tampered = await app.request(`${ARTIFACT_HTTP_PATH}/uploads/${init.uploadId}/complete`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-rakazo-upload-token": init.uploadToken,
      },
      body: JSON.stringify({
        parts: [parts[0]!, parts[1]!, { partNumber: 3, receipt: `${parts[2]!.receipt}x` }],
      }),
    });
    expect(tampered.status).toBe(400);

    // Valid completion assembles the artifact in part order and deletes all 3 staged parts.
    const completeRes = await app.request(
      `${ARTIFACT_HTTP_PATH}/uploads/${init.uploadId}/complete`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-rakazo-upload-token": init.uploadToken,
        },
        body: JSON.stringify({ parts: [parts[2]!, parts[0]!, parts[1]!] }),
      },
    );
    expect(completeRes.status).toBe(200);
    const created = (await completeRes.json()) as { id: string; size: number };
    expect(created.size).toBe(10);

    const download = await app.request(`${ARTIFACT_HTTP_PATH}/${created.id}`);
    expect(download.status).toBe(200);
    expect(await download.text()).toBe("abcdefghij");

    // Only the final artifact file remains on disk; all 3 staged parts were deleted.
    const storedFiles = await readdir(path.join(root, "artifacts", "space-1"));
    expect(storedFiles).toHaveLength(1);
    expect(harness.uploadPartRows).toHaveLength(0);
  });

  it("rejects unsupported mimeTypes at upload init and enforces per-user rate limits", async () => {
    const harness = createHarness(64);
    const { app } = await harness.setup(true);

    const badMime = await app.request(`${ARTIFACT_HTTP_PATH}/uploads`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        botId: "bot-1",
        name: "payload.bin",
        mimeType: "application/octet-stream",
        size: 10,
      }),
    });
    expect(badMime.status).toBe(400);

    vi.mocked(harness.prisma.$queryRaw).mockResolvedValueOnce([
      { count: CHUNKED_UPLOAD_INIT_RATE_LIMIT.maxRequests + 1 },
    ]);
    const limitedInit = await app.request(`${ARTIFACT_HTTP_PATH}/uploads`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        botId: "bot-1",
        name: "archive.zip",
        mimeType: "application/zip",
        size: 10,
      }),
    });
    expect(limitedInit.status).toBe(429);

    const okInit = await app.request(`${ARTIFACT_HTTP_PATH}/uploads`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        botId: "bot-1",
        name: "archive.zip",
        mimeType: "application/zip",
        size: 4,
      }),
    });
    expect(okInit.status).toBe(200);
    const init = (await okInit.json()) as { uploadId: string; uploadToken: string };

    vi.mocked(harness.prisma.$queryRaw).mockResolvedValueOnce([
      { count: CHUNKED_UPLOAD_PART_RATE_LIMIT.maxRequests + 1 },
    ]);
    const limitedPart = await app.request(
      `${ARTIFACT_HTTP_PATH}/uploads/${init.uploadId}/parts/1`,
      {
        method: "PUT",
        headers: {
          "content-type": "application/octet-stream",
          "x-rakazo-upload-token": init.uploadToken,
        },
        body: "abcd",
      },
    );
    expect(limitedPart.status).toBe(429);
  });

  it("deletes superseded part blobs on retry and cleans up newly stored blobs if DB tracking fails", async () => {
    const harness = createHarness(64);
    const { app, root } = await harness.setup(true);
    const initRes = await app.request(`${ARTIFACT_HTTP_PATH}/uploads`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        botId: "bot-1",
        name: "archive.zip",
        mimeType: "application/zip",
        size: 4,
      }),
    });
    const init = (await initRes.json()) as { uploadId: string; uploadToken: string };

    const putPart = (body: string) =>
      app.request(`${ARTIFACT_HTTP_PATH}/uploads/${init.uploadId}/parts/1`, {
        method: "PUT",
        headers: {
          "content-type": "application/octet-stream",
          "x-rakazo-upload-token": init.uploadToken,
        },
        body,
      });

    expect((await putPart("aaaa")).status).toBe(200);
    const firstKey = harness.uploadPartRows[0]?.storageKey;
    expect(firstKey).toBeTruthy();

    // Retry of the same part replaces the tracked row and removes the superseded blob.
    expect((await putPart("bbbb")).status).toBe(200);
    expect(harness.uploadPartRows).toHaveLength(1);
    expect(harness.uploadPartRows[0]?.storageKey).not.toBe(firstKey);
    const filesAfterRetry = await readdir(path.join(root, "artifacts", "space-1"));
    expect(filesAfterRetry).toHaveLength(1);

    // If tracking fails in Postgres, the newly stored blob is removed immediately.
    vi.mocked(harness.prisma.artifactUploadPart.upsert).mockRejectedValueOnce(
      new Error("db write failed"),
    );
    expect((await putPart("cccc")).status).toBe(500);
    const filesAfterFailure = await readdir(path.join(root, "artifacts", "space-1"));
    expect(filesAfterFailure).toHaveLength(1);
  });

  it("cleans up staged parts on terminal /complete failure and on DELETE without receipts", async () => {
    const harness = createHarness(64);
    const { app, root } = await harness.setup(true);

    // 1. Terminal /complete failure (e.g. bot deleted / IsolationError) removes staged blobs & rows.
    const init1 = (await (
      await app.request(`${ARTIFACT_HTTP_PATH}/uploads`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          botId: "bot-1",
          name: "doc.txt",
          mimeType: "text/plain",
          size: 4,
        }),
      })
    ).json()) as { uploadId: string; uploadToken: string };
    const part1 = (await (
      await app.request(`${ARTIFACT_HTTP_PATH}/uploads/${init1.uploadId}/parts/1`, {
        method: "PUT",
        headers: {
          "content-type": "application/octet-stream",
          "x-rakazo-upload-token": init1.uploadToken,
        },
        body: "hola",
      })
    ).json()) as { partNumber: number; receipt: string };
    expect(harness.uploadPartRows).toHaveLength(1);

    vi.mocked(harness.prisma.bot.findFirst).mockResolvedValueOnce(null);
    const failedComplete = await app.request(
      `${ARTIFACT_HTTP_PATH}/uploads/${init1.uploadId}/complete`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-rakazo-upload-token": init1.uploadToken,
        },
        body: JSON.stringify({ parts: [part1] }),
      },
    );
    expect(failedComplete.status).toBe(404);
    expect(harness.uploadPartRows).toHaveLength(0);
    expect(await readdir(path.join(root, "artifacts", "space-1"))).toEqual([]);

    // 2. DELETE without receipts still deletes all tracked parts and blobs.
    const init2 = (await (
      await app.request(`${ARTIFACT_HTTP_PATH}/uploads`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          botId: "bot-1",
          name: "doc2.txt",
          mimeType: "text/plain",
          size: 8,
          chunkSize: 4,
        }),
      })
    ).json()) as { uploadId: string; uploadToken: string };
    for (const partNumber of [1, 2]) {
      const res = await app.request(
        `${ARTIFACT_HTTP_PATH}/uploads/${init2.uploadId}/parts/${partNumber}`,
        {
          method: "PUT",
          headers: {
            "content-type": "application/octet-stream",
            "x-rakazo-upload-token": init2.uploadToken,
          },
          body: "1234",
        },
      );
      expect(res.status).toBe(200);
    }
    expect(harness.uploadPartRows).toHaveLength(2);
    expect(await readdir(path.join(root, "artifacts", "space-1"))).toHaveLength(2);

    const abortRes = await app.request(`${ARTIFACT_HTTP_PATH}/uploads/${init2.uploadId}`, {
      method: "DELETE",
      headers: { "x-rakazo-upload-token": init2.uploadToken },
    });
    expect(abortRes.status).toBe(200);
    expect(harness.uploadPartRows).toHaveLength(0);
    expect(await readdir(path.join(root, "artifacts", "space-1"))).toEqual([]);
  });

  it("sweeps expired staged upload parts and leaves unexpired parts intact", async () => {
    const harness = createHarness(64);
    const { app, root, artifacts } = await harness.setup(true);
    const init = (await (
      await app.request(`${ARTIFACT_HTTP_PATH}/uploads`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          botId: "bot-1",
          name: "doc.txt",
          mimeType: "text/plain",
          size: 8,
          chunkSize: 4,
        }),
      })
    ).json()) as { uploadId: string; uploadToken: string };

    for (const partNumber of [1, 2]) {
      const res = await app.request(
        `${ARTIFACT_HTTP_PATH}/uploads/${init.uploadId}/parts/${partNumber}`,
        {
          method: "PUT",
          headers: {
            "content-type": "application/octet-stream",
            "x-rakazo-upload-token": init.uploadToken,
          },
          body: "1234",
        },
      );
      expect(res.status).toBe(200);
    }
    // Mark part 1 as expired, keep part 2 unexpired.
    harness.uploadPartRows[0]!.expiresAt = new Date(Date.now() - 60_000);

    const removed = await sweepExpiredArtifactUploadParts({
      prisma: harness.prisma,
      artifacts,
    })();
    expect(removed).toBe(1);
    expect(harness.uploadPartRows).toHaveLength(1);
    expect(harness.uploadPartRows[0]?.partNumber).toBe(2);
    expect(await readdir(path.join(root, "artifacts", "space-1"))).toHaveLength(1);
  });
});
