import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createRouterClient } from "@orpc/server";
import type {
  AdapterContext,
  ObjectStorage,
  PortableFile,
  RemoteDiskProvider,
} from "@rakazo/adapter-kit";
import type { LocalAgentHomeStore as HomeStore } from "@rakazo/adapters";
import {
  checkpointComputerWorkspace,
  createAgentHomeStore,
  FakeSandboxProvider,
  LocalAgentHomeStore,
  ObjectAgentHomeStore,
  PrismaAgentHomeRecords,
  sandboxNotFoundError,
  toComputerRef,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import type { PrismaClient, SpaceKeyRecord } from "@rakazo/db";
import {
  asSystem,
  ContentKeyRing,
  createDb,
  createThreadEvents,
  LocalKeyProvider,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

const context: AdapterContext = {
  operationId: "test",
  traceId: "test",
  spaceId: "test",
  userId: "test",
  signal: new AbortController().signal,
};

describePostgres("erase computer (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let root: string;
  const ids: string[] = [];

  beforeAll(async () => {
    db = createDb(databaseUrl!);
    system = asSystem(db.prisma);
    root = await mkdtemp(join(process.cwd(), ".computer-erase-test-"));
  });

  afterAll(async () => {
    if (db) {
      await system.computerRun.deleteMany({ where: { spaceId: { in: ids } } });
      await system.organization.deleteMany({ where: { id: { in: ids } } });
      await system.user.deleteMany({ where: { email: { endsWith: "@erase.test" } } });
      await db.prisma.$disconnect();
      await db.pool.end();
    }
    if (root) await rm(root, { recursive: true, force: true });
  });

  const stores = {
    local: () => {
      const home = new LocalAgentHomeStore(join(root, randomUUID()));
      return { home, otherHost: home, pause: undefined };
    },
    object: () => {
      const storage = memoryBucket();
      const keys = ring();
      const host = () =>
        new ObjectAgentHomeStore(
          join(root, randomUUID()),
          storage,
          new PrismaAgentHomeRecords(system, keys),
        );
      return { home: host(), otherHost: host(), pause: () => pauseOnce(storage, "put") };
    },
    disk: () => {
      const disk = memoryDisk();
      const host = () =>
        Object.assign(
          createAgentHomeStore(join(root, randomUUID()), system, {
            REMOTE_DISK_PROVIDER: "archil",
            REMOTE_DISK_API_KEY: "test",
          }),
          { diskProvider: disk },
        );
      return { home: host(), otherHost: host(), pause: () => pauseOnce(disk, "writeFile") };
    },
  };

  async function fixture(home: HomeStore = stores.local().home) {
    const id = randomUUID();
    ids.push(id);
    const owner = `owner-${id}`;
    const member = `member-${id}`;
    await system.organization.create({
      data: { id, name: "Erase", slug: id, createdAt: new Date() },
    });
    await system.space.create({ data: { id, organizationId: id, name: "Erase" } });
    for (const [userId, role] of [
      [owner, "owner"],
      [member, "member"],
    ] as const) {
      await system.user.create({
        data: { id: userId, name: role, email: `${userId}@erase.test`, emailVerified: true },
      });
      await system.member.create({
        data: { id: userId, organizationId: id, userId, role, createdAt: new Date() },
      });
      await system.spaceMember.create({
        data: { id: userId, spaceId: id, organizationId: id, userId, role, createdAt: new Date() },
      });
    }
    const bot = async (name: string, computerId: string, data = {}) => {
      const created = await system.bot.create({
        data: { spaceId: id, userId: owner, name, color: "#000", computerId, ...data },
      });
      await system.thread.create({ data: { spaceId: id, userId: owner, botId: created.id } });
      return created;
    };
    const computer = (scope: string, data = {}) => {
      const key = randomUUID();
      return system.computer.create({
        data: {
          spaceId: id,
          userId: owner,
          scope,
          scopeKey: key,
          homeKey: key,
          kind: "fake",
          ...data,
        },
      });
    };
    const team = await computer("team");
    const dedicated = await computer("dedicated");
    const bots = {
      scout: await bot("Scout", team.id),
      atlas: await bot("Atlas", team.id),
      solo: await bot("Solo", dedicated.id, { spaceRole: "user" }),
    };
    const sandbox = new FakeSandboxProvider();
    const jobs = {
      cancel: vi.fn(async () => undefined),
      enqueue: vi.fn(async () => undefined),
      enqueueIn: vi.fn(async () => undefined),
      enqueueManyIn: vi.fn(async () => undefined),
      cancelIn: vi.fn(async () => undefined),
      close: vi.fn(),
    };
    const deps = {
      prisma: db.prisma,
      env: {},
      events: createThreadEvents(db.prisma),
      jobs,
      sandbox,
      home,
      dataDir: root,
    } as unknown as RouterDeps;
    const as = (userId: string, spaceId = id) => {
      const actor: Actor = {
        spaceId,
        userId,
        email: `${userId}@erase.test`,
        isDeploymentOwner: false,
      };
      return createRouterClient(createRouter(deps), { context: { actor } }).computer;
    };
    const row = (computerId: string) =>
      system.computer.findUniqueOrThrow({ where: { id: computerId } });
    const files = async (computerId: string) => {
      const { providerRef } = await row(computerId);
      return sandbox.boxes.get(providerRef!)!.files;
    };
    /** Boots the bot's computer, writes a file on it and saves it by stopping. */
    const save = async (botId: string, computerId: string, text: string) => {
      await as(owner).boot({ botId });
      (await files(computerId)).set("notes.md", { content: Buffer.from(text), executable: false });
      await as(owner).stop({ botId });
    };
    return { id, owner, member, team, dedicated, bots, sandbox, home, as, row, files, save, bot };
  }

  const names = async (home: HomeStore, homeKey: string) => {
    const found: string[] = [];
    for await (const file of home.exportHome(homeKey, context)) found.push(file.path);
    return found;
  };

  it.each(["local", "object", "disk"] as const)(
    "starts empty after an erase with a %s home and leaves the other computer alone",
    async (kind) => {
      const { home, otherHost } = stores[kind]();
      const { owner, team, dedicated, bots, as, row, files, save } = await fixture(home);
      await save(bots.scout.id, team.id, "one");
      await save(bots.scout.id, team.id, "two");
      await save(bots.solo.id, dedicated.id, "keep");
      // Another host has its own downloaded copy.
      expect(await names(otherHost, team.homeKey)).toContain("notes.md");
      const kept = await row(dedicated.id);
      const versions = (computerId: string) =>
        system.computerHomeVersion.count({ where: { computerId } });
      const keptVersions = await versions(dedicated.id);
      if (kind === "object") expect(await versions(team.id)).toBeGreaterThan(1);

      const status = await as(owner).erase({
        botId: bots.scout.id,
        expectedComputerId: team.id,
      });
      expect(status.state).toBe("running");
      expect(await row(team.id)).toMatchObject({
        homeStorageId: null,
        homeStorageKey: null,
        homeDiskId: null,
        homeInventory: null,
        homeRevision: "empty",
      });
      expect(await versions(team.id)).toBe(0);
      expect(await names(home, team.homeKey)).toEqual([]);
      expect(await names(otherHost, team.homeKey)).toEqual([]);
      expect((await files(team.id)).has("notes.md")).toBe(false);

      expect(await row(dedicated.id)).toEqual(kept);
      expect(await versions(dedicated.id)).toBe(keptVersions);
      await as(owner).boot({ botId: bots.solo.id });
      expect(Buffer.from((await files(dedicated.id)).get("notes.md")!.content).toString()).toBe(
        "keep",
      );
    },
  );

  it.each(["object", "disk"] as const)(
    "never points an erased computer at a %s save that was still uploading",
    async (kind) => {
      const { home, otherHost, pause } = stores[kind]();
      const { owner, dedicated, bots, as, row, files, save } = await fixture(home);
      await save(bots.solo.id, dedicated.id, "old");
      const staged = await mkdtemp(join(root, "staged-"));
      await writeFile(join(staged, "late.md"), "late");
      const upload = pause();
      const late = Promise.allSettled([otherHost.commit(dedicated.homeKey, staged, context)]);
      await upload.started;

      await as(owner).erase({ botId: bots.solo.id, expectedComputerId: dedicated.id });
      upload.release();
      await late;

      expect(await row(dedicated.id)).toMatchObject({ homeStorageId: null, homeDiskId: null });
      expect(await names(home, dedicated.homeKey)).toEqual([]);
      expect([...(await files(dedicated.id)).keys()]).toEqual([]);
    },
  );

  it.each(["local", "object", "disk"] as const)(
    "drops a %s save that outlived its claim and finishes copying after the erase",
    async (kind) => {
      const { home } = stores[kind]();
      const { owner, dedicated, bots, sandbox, as, row, files } = await fixture(home);
      await as(owner).boot({ botId: bots.solo.id });
      const copying = deferred();
      const release = deferred();
      vi.spyOn(sandbox, "exportWorkspace").mockImplementationOnce(async function* () {
        yield { path: "late.md", content: Buffer.from("late") };
        copying.resolve();
        await release.promise;
      });
      await system.computer.update({
        where: { id: dedicated.id },
        data: { state: "suspending", updatedAt: new Date(Date.now() - 10 * 60_000) },
      });
      const computer = await row(dedicated.id);
      const saving = checkpointComputerWorkspace(
        home,
        sandbox,
        computer.homeKey,
        toComputerRef(computer),
        context,
        { prisma: system, computer, trigger: "idle" },
      );
      await copying.promise;

      await as(owner).erase({ botId: bots.solo.id, expectedComputerId: dedicated.id });
      release.resolve();
      expect(await saving).toBeUndefined();

      expect(await row(dedicated.id)).toMatchObject({ homeStorageId: null, homeDiskId: null });
      expect(await names(home, dedicated.homeKey)).toEqual([]);
      expect([...(await files(dedicated.id)).keys()]).toEqual([]);
    },
  );

  it("ends empty when it is pressed again after failing part way", async () => {
    const { home } = stores.object();
    const { owner, dedicated, bots, sandbox, as, row, files, save } = await fixture(home);
    await save(bots.solo.id, dedicated.id, "old");
    const target = { botId: bots.solo.id, expectedComputerId: dedicated.id };

    const destroy = vi
      .spyOn(sandbox, "destroy")
      .mockRejectedValueOnce(new Error("The provider refused"));
    await expect(as(owner).erase(target)).rejects.toThrow("The provider refused");
    expect(destroy).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      discardUnsaved: true,
      requireRemoval: true,
    });
    expect(await row(dedicated.id)).toMatchObject({
      state: "error",
      providerRef: expect.any(String),
      homeStorageId: expect.any(String),
    });

    const update = vi
      .spyOn(db.prisma.computer, "updateMany")
      .mockRejectedValueOnce(new Error("connection lost"));
    await expect(as(owner).erase(target)).rejects.toThrow("connection lost");
    expect(update.mock.calls[0]![0].data).toMatchObject({ homeRevision: "empty" });
    update.mockRestore();
    expect(await row(dedicated.id)).toMatchObject({
      state: "error",
      homeStorageId: expect.any(String),
    });

    vi.spyOn(sandbox, "provision").mockRejectedValueOnce(new Error("No machine"));
    await expect(as(owner).erase(target)).rejects.toThrow("No machine");
    expect((await row(dedicated.id)).homeStorageId).toBeNull();

    await as(owner).erase(target);
    expect((await files(dedicated.id)).size).toBe(0);
  });

  it("keeps the disk until its mount token is revoked", async () => {
    const { home } = stores.disk();
    const { owner, dedicated, bots, sandbox, as, row, files, save } = await fixture(home);
    await save(bots.solo.id, dedicated.id, "old");
    await system.computer.update({
      where: { id: dedicated.id },
      data: { homeDiskMountTokenId: "token" },
    });
    const revokeMount = vi.fn().mockRejectedValueOnce(new Error("revoke failed"));
    Object.assign(home.diskProvider, { revokeMount });
    const target = { botId: bots.solo.id, expectedComputerId: dedicated.id };

    await expect(as(owner).erase(target)).rejects.toThrow("revoke failed");
    expect(await row(dedicated.id)).toMatchObject({
      state: "error",
      homeDiskId: expect.any(String),
      homeDiskMountTokenId: "token",
    });

    vi.spyOn(sandbox, "destroy").mockRejectedValueOnce(sandboxNotFoundError("gone"));
    await as(owner).erase(target);
    expect(revokeMount).toHaveBeenCalledTimes(2);
    expect(await row(dedicated.id)).toMatchObject({ homeDiskId: null, homeDiskMountTokenId: null });
    expect((await files(dedicated.id)).size).toBe(0);
  });

  it("erases only for someone who may", async () => {
    const { id, owner, member, team, dedicated, bots, as, files, bot } = await fixture();
    const shared = { botId: bots.scout.id, expectedComputerId: team.id };
    const solo = { botId: bots.solo.id, expectedComputerId: dedicated.id };
    for (const target of [shared, solo]) {
      expect((await as(owner).status({ botId: target.botId })).canErase).toBe(true);
      expect((await as(member).status({ botId: target.botId })).canErase).toBe(false);
      await expect(as(member).erase(target)).rejects.toMatchObject({ code: "FORBIDDEN" });
      // Restoring an earlier version replaces the whole home too.
      await expect(
        as(member).restoreHomeVersion({ botId: target.botId, versionId: "earlier" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    const other = await fixture();
    await expect(as(other.owner, other.id).erase(shared)).rejects.toThrow();

    // A private bot's member erases their own computer, and the owner cannot reach it.
    const hidden = await bot("Diary", team.id, { conversationMode: "private" });
    await as(member).boot({ botId: hidden.id });
    const status = await as(member).status({ botId: hidden.id });
    expect(status.canErase).toBe(true);
    const own = { botId: hidden.id, expectedComputerId: status.computerId! };
    await expect(as(owner).erase(own)).rejects.toThrow();
    (await files(own.expectedComputerId)).set("notes.md", {
      content: Buffer.from("private"),
      executable: false,
    });
    await as(member).erase(own);
    expect((await files(own.expectedComputerId)).has("notes.md")).toBe(false);

    // Neither machine can be replaced, so an erase would leave sign-ins behind.
    for (const kind of ["desktop", "wuying"]) {
      await system.computer.update({ where: { id: dedicated.id }, data: { kind } });
      expect((await as(owner).status({ botId: bots.solo.id })).canErase).toBe(false);
      await expect(as(owner).erase(solo)).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    expect(await system.computer.count({ where: { spaceId: id } })).toBe(3);
  });

  it("lets only someone who may change the computer drive or reset it", async () => {
    const { owner, member, team, dedicated, bots, as } = await fixture();
    const targets = [
      { botId: bots.scout.id, expectedComputerId: team.id },
      { botId: bots.solo.id, expectedComputerId: dedicated.id },
    ];
    for (const target of targets) {
      await as(owner).boot({ botId: target.botId });
      expect((await as(owner).status({ botId: target.botId })).canControl).toBe(true);
      expect((await as(member).status({ botId: target.botId })).canControl).toBe(false);
      await expect(as(member).takeover({ botId: target.botId })).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await expect(as(member).reset(target)).rejects.toMatchObject({ code: "FORBIDDEN" });
      await as(owner).takeover({ botId: target.botId });
      await as(owner).release({ botId: target.botId });
    }
  });

  it("ends control a member already held once they may not drive the computer", async () => {
    const { owner, member, team, bots, as, row } = await fixture();
    const botId = bots.scout.id;
    await as(owner).boot({ botId });
    // A lease taken before the member lost the right, or before this rule existed.
    const hold = async () => {
      const controlLeaseId = randomUUID();
      await system.computer.update({
        where: { id: team.id },
        data: {
          controlHolder: "user",
          controlLeaseId,
          controlLeaseExpiresAt: new Date(Date.now() + 60_000),
          controlBotId: botId,
          controlUserId: member,
        },
      });
      return controlLeaseId;
    };
    const ended = { controlHolder: "none", controlLeaseId: null, controlUserId: null };

    const controlLeaseId = await hold();
    await expect(as(member).heartbeat({ botId, controlLeaseId })).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(await row(team.id)).toMatchObject(ended);

    await hold();
    await expect(
      as(member).input({ botId, kind: "key", payload: { key: "a" } }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await row(team.id)).toMatchObject(ended);
  });

  it("refuses while a run, its save or another person uses the computer", async () => {
    const { id, owner, member, team, dedicated, bots, sandbox, as } = await fixture();
    await as(owner).boot({ botId: bots.scout.id });
    await as(owner).boot({ botId: bots.solo.id });
    const destroy = vi.spyOn(sandbox, "destroy");
    const targets = [
      { botId: bots.scout.id, expectedComputerId: team.id },
      { botId: bots.solo.id, expectedComputerId: dedicated.id },
    ];
    const refused = async () => {
      for (const target of targets)
        await expect(as(owner).erase(target)).rejects.toThrow(
          /^(Computer is busy|Someone else is using this computer)$/,
        );
    };

    const runs = [];
    // On the Team Computer it is the other bot's run.
    for (const botId of [bots.atlas.id, bots.solo.id]) {
      const { id: threadId } = await system.thread.findUniqueOrThrow({ where: { botId } });
      const base = { spaceId: id, botId, threadId, userId: owner, status: "running" };
      const task = await system.task.create({ data: { ...base, prompt: "Work" } });
      runs.push(
        await system.run.create({
          data: { ...base, taskId: task.id, trigger: "message", computerUseStartedAt: new Date() },
        }),
      );
    }
    await refused();

    // Stopped, but its last save still holds the computer.
    const runIds = runs.map((run) => run.id);
    await system.run.updateMany({ where: { id: { in: runIds } }, data: { status: "cancelled" } });
    for (const [index, target] of targets.entries()) {
      const key = { computerId: target.expectedComputerId, botId: target.botId };
      const held = { runId: runIds[index]!, fence: 5, expiresAt: new Date(Date.now() + 60_000) };
      await system.computerExecutionLease.upsert({
        where: { computerId_botId: key },
        create: { ...key, ...held },
        update: held,
      });
    }
    await refused();
    await system.computerExecutionLease.updateMany({
      where: { runId: { in: runIds } },
      data: { expiresAt: new Date(0) },
    });

    for (const target of targets)
      await system.computer.update({
        where: { id: target.expectedComputerId },
        data: {
          controlHolder: "user",
          controlLeaseId: randomUUID(),
          controlLeaseExpiresAt: new Date(Date.now() + 60_000),
          controlBotId: target.botId,
          controlUserId: member,
        },
      });
    await refused();
    expect(destroy).not.toHaveBeenCalled();
  });
});

/** Holds the next call of `method` until it is released. */
function pauseOnce<T extends object, K extends keyof T & string>(target: T, method: K) {
  const started = deferred();
  const released = deferred();
  const original = (target[method] as (...args: unknown[]) => Promise<unknown>).bind(target);
  (target as Record<string, unknown>)[method] = async (...args: unknown[]) => {
    delete (target as Record<string, unknown>)[method];
    started.resolve();
    await released.promise;
    return original(...args);
  };
  return { started: started.promise, release: () => released.resolve() };
}

function memoryBucket(): ObjectStorage {
  const objects = new Map<string, Buffer>();
  return {
    put: async (key, body) => {
      const parts: Uint8Array[] = [];
      for await (const part of body) parts.push(part);
      objects.set(key, Buffer.concat(parts));
    },
    async *get(key) {
      const bytes = objects.get(key);
      if (!bytes) throw new Error(`No object ${key}`);
      yield bytes;
    },
    async *list(prefix) {
      for (const [key, bytes] of objects)
        if (key.startsWith(prefix)) yield { key, lastModified: new Date(), size: bytes.length };
    },
    delete: async (keys) => {
      for (const key of keys) objects.delete(key);
    },
  };
}

function memoryDisk() {
  const disks = new Map<string, Map<string, PortableFile>>();
  return {
    createDisk: async () => {
      const diskId = randomUUID();
      disks.set(diskId, new Map());
      return { diskId };
    },
    writeFile: async (diskId: string, file: PortableFile) => {
      disks.get(diskId)!.set(file.path, file);
    },
    listAllFilePaths: async (diskId: string) => [...disks.get(diskId)!.keys()],
    deleteFiles: async (diskId: string, paths: readonly string[]) => {
      for (const path of paths) disks.get(diskId)!.delete(path);
    },
    async *exportFiles(diskId: string) {
      yield* disks.get(diskId)!.values();
    },
  } as unknown as RemoteDiskProvider;
}

function ring() {
  const keys: SpaceKeyRecord[] = [];
  return new ContentKeyRing(new LocalKeyProvider([{ id: "k1", key: randomBytes(32) }]), {
    forSpace: async (spaceId) => keys.filter((row) => row.spaceId === spaceId),
    byId: async (keyId) => keys.find((row) => row.id === keyId),
    insert: async (record) => {
      keys.push(record);
      return record;
    },
    rowContext: async () => undefined,
    sampleByMasterKey: async () => [],
  });
}
