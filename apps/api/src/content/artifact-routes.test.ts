import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalArtifactStore } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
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

  return { rows, prisma, publishSpaceChange, setup };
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
  });
});
