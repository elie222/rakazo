import type { SecretStore } from "@rakazo/adapter-kit";
import { attachmentComputerPath } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { asSystem, createDb, runAsTenant } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prepareFileShare, spaceFileTools } from "./run-tools-space-files.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;
const WEB = "https://app.example.test";

describePostgres("space file tools (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const userId = `space-file-user-${suffix}`;
  const organizationId = `space-file-org-${suffix}`;
  const spaceId = `space-file-space-${suffix}`;
  const otherSpaceId = `space-file-other-${suffix}`;
  const bytes = new Uint8Array([1, 2, 3, 4, 5]);
  const blobs = new Map<string, Uint8Array>();
  const sealed = new Map<string, string>();
  let sealedCount = 0;
  const secrets = {
    async put(plaintext: string) {
      sealedCount += 1;
      const id = `secret-${sealedCount}-${suffix}`;
      sealed.set(id, plaintext);
      return { id, ciphertext: `ref:${id}` };
    },
    async load(ref: string) {
      const value = sealed.get(ref.slice(4));
      if (value === undefined) throw new Error("unreadable");
      return value;
    },
    async delete(ref: string) {
      sealed.delete(ref.slice(4));
    },
  } as unknown as SecretStore;
  let prisma: PrismaClient;
  let system: PrismaClient;
  let close: () => Promise<void>;
  let botId: string;
  let rootId: string;
  let latestId: string;
  let otherId: string;
  const signal = new AbortController().signal;

  const toolCall = (name: string, args: Record<string, unknown>) =>
    ({ name, args, executionId: "e", finish: (result: unknown) => result }) as never;

  function context() {
    const writes: string[] = [];
    const ctx = {
      deps: {
        prisma,
        artifacts: {
          get: async (key: string) => {
            const found = blobs.get(key);
            if (!found) throw new Error(`missing blob ${key}`);
            return found;
          },
        },
        sandbox: {
          writeFile: async (_computer: unknown, file: { path: string }) => {
            writes.push(file.path);
          },
        },
        secretStore: secrets,
        webOrigin: WEB,
        events: { append: async () => undefined },
      },
      run: { spaceId, userId },
      runId: `run-${suffix}`,
      bot: { id: botId },
      thread: { id: `thread-${suffix}` },
      context: { signal },
      computer: {
        mode: "team" as const,
        available: true,
        get: async () => ({ id: "computer" }),
        checkpoint: { markDirty() {} },
      },
      secrets: [] as string[],
    };
    return { ctx: ctx as never, writes };
  }

  const asOwner = <T>(fn: () => Promise<T>) => runAsTenant({ spaceId, userId }, fn);

  beforeAll(async () => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    system = asSystem(prisma);
    close = async () => {
      await db.prisma.$disconnect();
      await db.pool.end();
    };
    await system.user.create({
      data: { id: userId, name: userId, email: `${userId}@rakazo.test`, emailVerified: false },
    });
    await system.organization.create({
      data: {
        id: organizationId,
        name: "Space files",
        slug: organizationId,
        createdAt: new Date(),
      },
    });
    for (const id of [spaceId, otherSpaceId]) {
      await system.space.create({ data: { id, organizationId, name: id } });
    }
    botId = (
      await system.bot.create({
        data: { spaceId, userId, name: "Scout", color: "blue" },
      })
    ).id;
    const rootKey = `blob-root-${suffix}`;
    const latestKey = `blob-latest-${suffix}`;
    blobs.set(latestKey, bytes);
    const root = await system.artifact.create({
      data: {
        spaceId,
        userId,
        botId,
        name: "plan.txt",
        mimeType: "text/plain",
        size: 2,
        hash: "v1",
        storageKey: rootKey,
        version: 1,
      },
    });
    rootId = root.id;
    const latest = await system.artifact.create({
      data: {
        spaceId,
        userId,
        botId,
        name: "plan.txt",
        mimeType: "text/plain",
        size: bytes.byteLength,
        hash: "v2",
        storageKey: latestKey,
        version: 2,
        rootArtifactId: rootId,
      },
    });
    latestId = latest.id;
    otherId = (
      await system.artifact.create({
        data: {
          spaceId: otherSpaceId,
          userId,
          name: "plan-other.txt",
          mimeType: "text/plain",
          size: 1,
          hash: "other",
          storageKey: `blob-other-${suffix}`,
        },
      })
    ).id;
  });

  afterAll(async () => {
    if (!prisma) return;
    await system.organization.deleteMany({ where: { id: organizationId } });
    await system.user.deleteMany({ where: { id: userId } });
    await close();
  });

  it("lists the Space's files through the one query the Artifacts tab uses", async () => {
    const { ctx } = context();
    const result = await asOwner(() =>
      spaceFileTools.list_space_files!(ctx, toolCall("list_space_files", { query: " plan " })),
    );
    expect(result).toEqual({
      files: [
        {
          id: rootId,
          name: "plan.txt",
          type: "text/plain",
          size: bytes.byteLength,
          versions: 2,
          madeBy: "Scout",
          updatedAt: expect.any(String),
        },
      ],
    });
  });

  it("copies the newest version into the workspace, and only a file in this Space", async () => {
    const { ctx, writes } = context();
    const result = await asOwner(() =>
      spaceFileTools.open_space_file!(ctx, toolCall("open_space_file", { artifact_id: rootId })),
    );
    expect(result).toEqual({
      path: attachmentComputerPath(latestId, "text/plain"),
      name: "plan.txt",
      type: "text/plain",
      size: bytes.byteLength,
      version: 2,
    });
    expect(writes).toHaveLength(1);
    const missing = await asOwner(() =>
      spaceFileTools.open_space_file!(ctx, toolCall("open_space_file", { artifact_id: otherId })),
    );
    expect(missing).toEqual({ error: "No file with this id in this Space." });
  });

  it("makes and stops a link, and reports a missing file plainly", async () => {
    const { ctx } = context();
    const shared = await asOwner(() =>
      spaceFileTools.share_file_link!(ctx, toolCall("share_file_link", { artifact_id: rootId })),
    );
    expect(shared).toEqual({
      url: expect.stringMatching(
        /^https:\/\/app\.example\.test\/api\/v1\/files\/shared\/[\w-]{43}\/plan\.txt$/,
      ),
    });
    expect(
      await asOwner(() =>
        spaceFileTools.stop_file_link!(ctx, toolCall("stop_file_link", { artifact_id: rootId })),
      ),
    ).toEqual({ ok: true });
    const again = (await asOwner(() =>
      spaceFileTools.share_file_link!(ctx, toolCall("share_file_link", { artifact_id: latestId })),
    )) as { url: string };
    expect(again.url).not.toBe((shared as { url: string }).url);
    await asOwner(() =>
      spaceFileTools.stop_file_link!(ctx, toolCall("stop_file_link", { artifact_id: rootId })),
    );
    expect(
      await asOwner(() =>
        spaceFileTools.share_file_link!(ctx, toolCall("share_file_link", { artifact_id: otherId })),
      ),
    ).toEqual({ error: "No file with this id in this Space." });
  });

  it("names the file on the approval card, and refuses one this Space does not have", async () => {
    const { ctx } = context();
    const share = {
      name: "share_file_link",
      args: { artifact_id: rootId },
      nextApprovedTool: undefined,
      fleetSummary: undefined as { title: string } | undefined,
    };
    expect(await asOwner(() => prepareFileShare(ctx, share as never))).toBeUndefined();
    expect(share.fleetSummary).toMatchObject({
      title: "Make “plan.txt” a public download link?",
    });
    const stop = {
      name: "stop_file_link",
      args: { artifact_id: latestId },
      nextApprovedTool: undefined,
      fleetSummary: undefined as { title: string; lines: string[] } | undefined,
    };
    expect(await asOwner(() => prepareFileShare(ctx, stop as never))).toBeUndefined();
    expect(stop.fleetSummary).toEqual({
      title: "Turn off the public link for “plan.txt”?",
      lines: ["Anyone who already has the link can no longer download the file."],
    });
    const missing = {
      name: "share_file_link",
      args: { artifact_id: otherId },
      nextApprovedTool: undefined,
      fleetSummary: undefined,
    };
    expect(await asOwner(() => prepareFileShare(ctx, missing as never))).toEqual({
      error: "No file with this id in this Space.",
    });
    expect(missing.fleetSummary).toBeUndefined();
  });
});
