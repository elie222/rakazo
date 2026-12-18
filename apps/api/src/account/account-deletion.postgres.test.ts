import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  AdapterContext,
  ArtifactStore,
  ComputerRef,
  JobPublisher,
  PortableFile,
  SandboxProvider,
} from "@rakazo/adapter-kit";
import {
  checkpointAndRecordComputerWorkspace,
  ObjectAgentHomeStore,
  PrismaAgentHomeRecords,
  sandboxNotFoundError,
  teamBrowserProfileName,
} from "@rakazo/adapters";
import { ClientError } from "@rakazo/core";
import type { PrismaClient, SpaceKeyRecord, SpaceKeyStore } from "@rakazo/db";
import {
  asSystem,
  ContentKeyRing,
  computerHomeKey,
  computerScopeKey,
  createDb,
  createThreadEvents,
  ensureComputerRecord,
  LocalKeyProvider,
  leaveSpace,
  legacyTeamHomeKey,
  lockSpaceForContentCreation,
  runAsSystem,
  SpaceDeletionInProgressError,
} from "@rakazo/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryObjectStorage } from "../../../../packages/adapters/src/storage/object-storage.test-support.js";
import type { SpaceDeletionDeps } from "../spaces/space-deletion.js";
import { deleteAccountContent } from "./account-deletion.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

describePostgres("account deletion on bot computers (PostgreSQL)", () => {
  let prisma: PrismaClient;
  let system: PrismaClient;
  let close: () => Promise<void>;
  let suffix: string;
  let root: string;
  let storage: MemoryObjectStorage;
  let records: PrismaAgentHomeRecords;
  let home: ObjectAgentHomeStore;
  let sandbox: ReturnType<typeof fakeSandbox>;
  let ids: ReturnType<typeof fixtureIds>;

  const context: AdapterContext = {
    operationId: "test",
    traceId: "test",
    spaceId: "test",
    userId: "test",
    signal: new AbortController().signal,
  };
  const jobs = {
    cancel: vi.fn(),
    enqueue: vi.fn(),
    enqueueManyIn: vi.fn(),
  } as unknown as JobPublisher;
  const cancelForDeletedUser = vi.fn(async () => undefined);
  const deleteAccount = (
    userId: string,
    secrets?: SpaceDeletionDeps["secrets"],
    remove: ArtifactStore["remove"] = vi.fn(),
  ) =>
    runAsSystem("account deletion test", () =>
      deleteAccountContent(
        {
          ...(secrets ? { secrets } : {}),
          prisma,
          memoryProviders: { resolve: async () => null },
          sandbox: sandbox as unknown as SandboxProvider,
          home,
          jobs,
          artifacts: { remove } as unknown as ArtifactStore,
          billing: { cancelForDeletedUser },
          events: createThreadEvents(prisma),
          dataDir: root,
        },
        userId,
      ),
    );
  /** Another API or worker host: same bucket and database, its own empty cache. */
  const freshHost = async () =>
    new ObjectAgentHomeStore(
      await mkdtemp(path.join(tmpdir(), "rakazo-account-delete-host-")),
      storage,
      records,
    );
  const storedFiles = async (homeKey: string) => {
    const files: string[] = [];
    for await (const file of (await freshHost()).exportHome(homeKey, context))
      files.push(file.path);
    return files.sort();
  };

  beforeAll(async () => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    system = asSystem(prisma);
    close = async () => {
      await db.prisma.$disconnect();
      await db.pool.end();
    };
  });

  afterAll(async () => {
    await close?.();
  });

  beforeEach(async () => {
    suffix = `${process.pid}-${Date.now()}-${randomBytes(3).toString("hex")}`;
    ids = fixtureIds(suffix);
    root = await mkdtemp(path.join(tmpdir(), "rakazo-account-delete-"));
    storage = new MemoryObjectStorage();
    records = new PrismaAgentHomeRecords(system, memoryRing());
    home = new ObjectAgentHomeStore(root, storage, records);
    sandbox = fakeSandbox();
    cancelForDeletedUser.mockClear();
    await seed();
    return async () => {
      await system.organization.deleteMany({
        where: { id: { in: [ids.personalOrg, ids.sharedOrg] } },
      });
      await system.user.deleteMany({ where: { id: { in: [ids.leaver, ids.stayer] } } });
      await rm(root, { recursive: true, force: true });
    };
  });

  /**
   * The leaver has a personal organization (space with a Team Computer and a bot with its own
   * computer) and shares an organization with the stayer: a space both use, and a space only
   * the leaver uses. In the shared space the stayer owns the Team Computer from before each
   * person got their own, which still holds the leaver's bot folder and browser profile.
   */
  async function seed() {
    const now = new Date();
    await system.user.createMany({
      data: [ids.leaver, ids.stayer].map((id) => ({
        id,
        name: id,
        email: `${id}@rakazo.test`,
        emailVerified: false,
      })),
    });
    await system.organization.createMany({
      data: [ids.personalOrg, ids.sharedOrg].map((id) => ({
        id,
        name: id,
        slug: id,
        createdAt: now,
      })),
    });
    await system.space.createMany({
      data: [
        { id: ids.personalSpace, organizationId: ids.personalOrg, name: "Mine", isDefault: true },
        { id: ids.sharedSpace, organizationId: ids.sharedOrg, name: "Ours", isDefault: true },
        { id: ids.soloSpace, organizationId: ids.sharedOrg, name: "Only mine" },
      ],
    });
    // Members join each organization's default space by trigger.
    await system.member.createMany({
      data: [
        { org: ids.personalOrg, user: ids.leaver },
        { org: ids.sharedOrg, user: ids.leaver },
        { org: ids.sharedOrg, user: ids.stayer },
      ].map(({ org, user }) => ({
        id: `${org}-${user}`,
        organizationId: org,
        userId: user,
        role: "owner",
        createdAt: now,
      })),
    });
    await system.spaceMember.create({
      data: {
        id: `${ids.soloSpace}-member`,
        spaceId: ids.soloSpace,
        organizationId: ids.sharedOrg,
        userId: ids.leaver,
        role: "owner",
        createdAt: now,
      },
    });

    const team = (spaceId: string, userId: string, providerRef: string, state = "stopped") => ({
      id: `${providerRef}-row`,
      spaceId,
      userId,
      scope: "team",
      scopeKey: computerScopeKey({ mode: "team", spaceId, userId }),
      homeKey: computerHomeKey({ mode: "team", spaceId, userId }),
      kind: "e2b",
      providerRef,
      state,
    });
    await system.computer.createMany({
      data: [
        team(ids.personalSpace, ids.leaver, `sb-personal-${suffix}`),
        team(ids.soloSpace, ids.leaver, `sb-solo-${suffix}`),
        team(ids.sharedSpace, ids.leaver, `sb-own-${suffix}`, "running"),
        {
          ...team(ids.sharedSpace, ids.stayer, `sb-legacy-${suffix}`),
          homeKey: legacyTeamHomeKey(ids.sharedSpace),
        },
        {
          id: `sb-dedicated-${suffix}-row`,
          spaceId: ids.personalSpace,
          userId: ids.leaver,
          scope: "dedicated",
          scopeKey: `bot:${ids.dedicatedBot}`,
          homeKey: ids.dedicatedBot,
          kind: "e2b",
          providerRef: `sb-dedicated-${suffix}`,
        },
      ],
    });
    const bot = (id: string, spaceId: string, userId: string, computerId: string) => ({
      id,
      spaceId,
      userId,
      name: id,
      color: "blue",
      computerId,
    });
    await system.bot.createMany({
      data: [
        bot(ids.personalBot, ids.personalSpace, ids.leaver, `sb-personal-${suffix}-row`),
        bot(ids.dedicatedBot, ids.personalSpace, ids.leaver, `sb-dedicated-${suffix}-row`),
        bot(ids.soloBot, ids.soloSpace, ids.leaver, `sb-solo-${suffix}-row`),
        bot(ids.leaverBot, ids.sharedSpace, ids.leaver, `sb-own-${suffix}-row`),
        bot(ids.stayerBot, ids.sharedSpace, ids.stayer, `sb-legacy-${suffix}-row`),
      ],
    });

    for (const [homeKey, files] of [
      [computerHomeKey({ mode: "team", spaceId: ids.personalSpace, userId: ids.leaver }), ["a"]],
      [computerHomeKey({ mode: "team", spaceId: ids.soloSpace, userId: ids.leaver }), ["a"]],
      [ids.dedicatedBot, ["a"]],
      [
        computerHomeKey({ mode: "team", spaceId: ids.sharedSpace, userId: ids.leaver }),
        [`bots/${ids.leaverBot}/notes.txt`, "shared/mine.txt"],
      ],
      [
        legacyTeamHomeKey(ids.sharedSpace),
        [
          `bots/${ids.leaverBot}/old.txt`,
          `.browser-profiles/${teamBrowserProfileName(ids.leaverBot)}/Cookies`,
          `bots/${ids.stayerBot}/work.txt`,
          `.browser-profiles/${teamBrowserProfileName(ids.stayerBot)}/Cookies`,
          "shared/plan.txt",
        ],
      ],
    ] as const) {
      await home.commit(homeKey, await staged(files), context);
    }
  }

  /** A collection with a record, and a lesson on the bot that stays; private when memberUserId is set. */
  async function collectionAndLesson(userId: string, memberUserId: string | null) {
    const collection = await system.collection.create({
      data: {
        spaceId: ids.sharedSpace,
        name: "Contacts",
        createdByUserId: userId,
        memberUserId,
        fields: [],
        views: [],
      },
    });
    await system.collectionRecord.create({
      data: { spaceId: ids.sharedSpace, collectionId: collection.id, values: {} },
    });
    const lesson = await system.taughtSkill.create({
      data: {
        spaceId: ids.sharedSpace,
        botId: ids.stayerBot,
        userId,
        memberUserId,
        goal: "File expenses",
        status: "saved",
      },
    });
    return { collectionId: collection.id, lessonId: lesson.id };
  }

  it("deletes every computer of the account and its own spaces, and only its folders elsewhere", async () => {
    const legacyKey = legacyTeamHomeKey(ids.sharedSpace);
    const legacyStorage = (
      await system.computer.findUniqueOrThrow({ where: { homeKey: legacyKey } })
    ).homeStorageId;

    await deleteAccount(ids.leaver);

    expect(sandbox.destroyed.sort()).toEqual(
      [
        `sb-dedicated-${suffix}`,
        `sb-own-${suffix}`,
        `sb-personal-${suffix}`,
        `sb-solo-${suffix}`,
      ].sort(),
    );
    expect(
      await system.computer.findMany({
        where: { OR: [{ userId: ids.leaver }, { spaceId: { in: [ids.personalSpace] } }] },
      }),
    ).toEqual([]);
    expect(
      (await system.space.findMany({ where: { id: { in: ids.spaces } } })).map(({ id }) => id),
    ).toEqual([ids.sharedSpace]);
    expect(
      (await system.bot.findMany({ where: { id: { in: ids.bots } } })).map(({ id }) => id),
    ).toEqual([ids.stayerBot]);

    // The stayer's computer keeps its own work, on any host, and loses the leaver's.
    expect(await storedFiles(legacyKey)).toEqual(
      [
        `.browser-profiles/${teamBrowserProfileName(ids.stayerBot)}/Cookies`,
        `bots/${ids.stayerBot}/work.txt`,
        "shared/plan.txt",
      ].sort(),
    );
    expect(sandbox.destroyed).not.toContain(`sb-legacy-${suffix}`);

    // Nothing of the leaver's homes is left on this host, and the sweep empties the bucket of
    // them: only the stayer's home is still stored.
    expect(await readdir(path.join(root, "homes"))).toEqual([legacyKey]);
    await home.sweep();
    expect(new Set([...storage.objects.keys()].map((key) => key.split("/")[1]))).toEqual(
      new Set([legacyStorage]),
    );
  });

  it("deletes the sealed link tokens of the account's pages with its spaces, and only those", async () => {
    const sharedPage = async (spaceId: string, userId: string, name: string) => {
      const secret = await system.secret.create({
        data: { userId, spaceId, kind: "page_share", ciphertext: `ref-${name}-${suffix}` },
      });
      await system.page.create({
        data: { spaceId, userId, title: name, visibility: "link", shareSecretId: secret.id },
      });
      return secret.id;
    };
    const leaving = [
      await sharedPage(ids.personalSpace, ids.leaver, "personal"),
      await sharedPage(ids.soloSpace, ids.leaver, "solo"),
      await sharedPage(ids.sharedSpace, ids.leaver, "member"),
    ];
    const staying = await sharedPage(ids.sharedSpace, ids.stayer, "stayer");
    const secrets = { delete: vi.fn(async (_ref: string) => {}) };

    // The account's rows are still there: only the deletion of its content took the tokens.
    await deleteAccount(ids.leaver, secrets);
    expect(await system.user.count({ where: { id: ids.leaver } })).toBe(1);
    expect(
      (await system.secret.findMany({ where: { id: { in: [...leaving, staying] } } })).map(
        (secret) => secret.id,
      ),
    ).toEqual([staying]);
    expect(secrets.delete.mock.calls.map(([ref]) => ref).sort()).toEqual(
      ["member", "personal", "solo"].map((name) => `ref-${name}-${suffix}`),
    );
  });

  it("deletes the account's private chats, collections and lessons in Spaces that stay, and only those", async () => {
    const privateChat = await system.thread.create({
      data: {
        spaceId: ids.sharedSpace,
        userId: ids.leaver,
        memberBotId: ids.stayerBot,
        memberUserId: ids.leaver,
      },
    });
    const stayerChat = await system.thread.create({
      data: {
        spaceId: ids.sharedSpace,
        userId: ids.stayer,
        memberBotId: ids.stayerBot,
        memberUserId: ids.stayer,
      },
    });
    await system.memberMemoryDocument.create({
      data: {
        spaceId: ids.sharedSpace,
        botId: ids.stayerBot,
        memberUserId: ids.leaver,
        path: "MEMORY.md",
        content: "private note",
      },
    });
    await system.memorySuggestion.create({
      data: {
        spaceId: ids.sharedSpace,
        botId: ids.stayerBot,
        proposerUserId: ids.leaver,
        content: "private suggestion",
      },
    });
    const storageKey = `fake/${suffix}/leaver-private.pdf`;
    await system.artifact.create({
      data: {
        spaceId: ids.sharedSpace,
        botId: ids.stayerBot,
        userId: ids.leaver,
        memberUserId: ids.leaver,
        name: "leaver-private.pdf",
        mimeType: "application/pdf",
        size: 1,
        hash: "fake-hash",
        storageKey,
      },
    });
    await collectionAndLesson(ids.leaver, ids.leaver);
    const stayerRows = await collectionAndLesson(ids.stayer, ids.stayer);
    // What the leaver shared with the Space stays.
    const sharedRows = await collectionAndLesson(ids.leaver, null);

    // A store outage fails the deletion with the file still listed, so the retry removes it.
    const outage = vi.fn(async () => {
      throw new Error("store unavailable");
    });
    await expect(deleteAccount(ids.leaver, undefined, outage)).rejects.toThrow("store unavailable");
    expect(await system.artifact.count({ where: { storageKey } })).toBe(1);
    const remove = vi.fn(async () => undefined);
    await deleteAccount(ids.leaver, undefined, remove);
    expect(remove).toHaveBeenCalledWith(storageKey, expect.anything());
    expect(await system.artifact.count({ where: { storageKey } })).toBe(0);

    expect(
      (
        await system.thread.findMany({ where: { id: { in: [privateChat.id, stayerChat.id] } } })
      ).map(({ id }) => id),
    ).toEqual([stayerChat.id]);
    expect(await system.memberMemoryDocument.count({ where: { memberUserId: ids.leaver } })).toBe(
      0,
    );
    expect(await system.memorySuggestion.count({ where: { proposerUserId: ids.leaver } })).toBe(0);
    const inSharedSpace = { where: { spaceId: ids.sharedSpace } };
    const keptCollections = [stayerRows.collectionId, sharedRows.collectionId].sort();
    expect((await system.collection.findMany(inSharedSpace)).map(({ id }) => id).sort()).toEqual(
      keptCollections,
    );
    expect(
      (await system.collectionRecord.findMany(inSharedSpace))
        .map(({ collectionId }) => collectionId)
        .sort(),
    ).toEqual(keptCollections);
    expect((await system.taughtSkill.findMany(inSharedSpace)).map(({ id }) => id).sort()).toEqual(
      [stayerRows.lessonId, sharedRows.lessonId].sort(),
    );
  });

  it("keeps the computer when teardown is inconclusive and finishes after the provider confirms deletion", async () => {
    const dedicatedRef = `sb-dedicated-${suffix}`;
    const dedicated = { where: { id: `${dedicatedRef}-row` } };
    sandbox.failDestroy.add(dedicatedRef);
    await expect(deleteAccount(ids.leaver)).rejects.toThrow("provider unavailable");
    // A computer the provider could not confirm gone keeps its handle (and a dedicated one its
    // bot), so the retry can destroy it.
    expect(await system.computer.findUnique(dedicated)).toMatchObject({
      providerRef: dedicatedRef,
    });
    expect(await system.bot.findUnique({ where: { id: ids.dedicatedBot } })).not.toBeNull();

    sandbox.failDestroy.clear();
    sandbox.beforeDestroy = async (providerRef) => {
      if (providerRef === dedicatedRef)
        throw sandboxNotFoundError("The computer's provider connection is no longer configured");
    };
    await expect(deleteAccount(ids.leaver)).rejects.toThrow("provider connection");
    expect(await system.computer.findUnique(dedicated)).toMatchObject({
      providerRef: dedicatedRef,
    });
    expect(await storedFiles(ids.dedicatedBot)).toContain("a");

    sandbox.beforeDestroy = undefined;
    // The provider treats its already deleted computers as successful deletes on retry.
    const personalRef = `sb-personal-${suffix}`;
    sandbox.absent.add(dedicatedRef);
    sandbox.absent.add(personalRef);
    const previousAttempts = sandbox.destroyAttempts.length;
    await deleteAccount(ids.leaver);
    expect(sandbox.destroyAttempts.slice(previousAttempts)).toEqual(
      expect.arrayContaining([dedicatedRef, personalRef]),
    );
    expect(sandbox.destroyed).not.toContain(dedicatedRef);
    expect(sandbox.destroyed).not.toContain(personalRef);

    const completedAttempts = [...sandbox.destroyAttempts];
    await deleteAccount(ids.leaver);
    expect(sandbox.destroyAttempts).toEqual(completedAttempts);

    expect(await system.computer.findMany({ where: { userId: ids.leaver } })).toEqual([]);
    expect(await system.bot.findMany({ where: { userId: ids.leaver } })).toEqual([]);
    expect(await system.bot.findUnique({ where: { id: ids.stayerBot } })).not.toBeNull();
    expect(await storedFiles(legacyTeamHomeKey(ids.sharedSpace))).toContain(
      `bots/${ids.stayerBot}/work.txt`,
    );
  });

  it.each(["sb-dedicated", "sb-own"])(
    "reopens Spaces and leaves billing active when %s needs its connection restored",
    async (computer) => {
      const ref = `${computer}-${suffix}`;
      sandbox.assertDestroyConnection = async ({ providerRef }) => {
        if (providerRef === ref)
          throw new ClientError(
            "CONFLICT",
            "Reconnect the original computer provider and try again",
          );
      };

      await expect(deleteAccount(ids.leaver)).rejects.toMatchObject({ kind: "CONFLICT" });
      expect(cancelForDeletedUser).not.toHaveBeenCalled();
      expect(await system.space.findUnique({ where: { id: ids.personalSpace } })).toMatchObject({
        deletingAt: null,
        deletionClaimId: null,
      });
      expect(await system.computer.findUnique({ where: { id: `${ref}-row` } })).toMatchObject({
        providerRef: ref,
      });
      expect(await storedFiles(ids.dedicatedBot)).toContain("a");
      expect(sandbox.destroyAttempts).toEqual([]);
    },
  );

  it("allows a shared computer to transfer without its departing owner's connection", async () => {
    const ref = `sb-own-${suffix}`;
    await system.spaceMember.update({
      where: { spaceId_userId: { spaceId: ids.sharedSpace, userId: ids.leaver } },
      data: { role: "member" },
    });
    sandbox.assertDestroyConnection = async ({ providerRef }) => {
      if (providerRef === ref) throw new Error("original connection unavailable");
    };

    await deleteAccount(ids.leaver);
    expect(await system.computer.findUnique({ where: { id: `${ref}-row` } })).toMatchObject({
      providerRef: ref,
      userId: ids.stayer,
    });
    expect(sandbox.destroyAttempts).not.toContain(ref);
  });

  it("checks a computer before billing if the only successor leaves during preflight", async () => {
    const ref = `sb-own-${suffix}`;
    await system.spaceMember.update({
      where: { spaceId_userId: { spaceId: ids.sharedSpace, userId: ids.stayer } },
      data: { role: "member" },
    });
    let successorLeft = false;
    sandbox.assertDestroyConnection = async ({ providerRef }) => {
      if (providerRef === `sb-solo-${suffix}` && !successorLeft) {
        successorLeft = true;
        await leaveSpace({ prisma, jobs }, { spaceId: ids.sharedSpace, userId: ids.stayer });
      }
      if (providerRef === ref) throw new ClientError("CONFLICT", "Computer connection unavailable");
    };

    await expect(deleteAccount(ids.leaver)).rejects.toMatchObject({ kind: "CONFLICT" });
    expect(cancelForDeletedUser).not.toHaveBeenCalled();
    expect(sandbox.destroyAttempts).toEqual([]);
    expect(successorLeft).toBe(true);
    expect(await system.space.findUnique({ where: { id: ids.personalSpace } })).toMatchObject({
      deletionClaimId: null,
    });
  });

  it("lets the retirement job handle a surviving member's private computer", async () => {
    const computer = await ensureComputerRecord(system, {
      mode: "member",
      spaceId: ids.sharedSpace,
      userId: ids.stayer,
      botId: ids.leaverBot,
      kind: "e2b",
    });
    const providerRef = `sb-private-${suffix}`;
    await system.computer.update({ where: { id: computer.id }, data: { providerRef } });
    sandbox.failDestroy.add(providerRef);
    sandbox.assertDestroyConnection = async (ref) => {
      if (ref.providerRef === providerRef) throw new Error("provider unavailable");
    };

    await deleteAccount(ids.leaver);

    expect(await system.bot.findUnique({ where: { id: ids.leaverBot } })).toBeNull();
    expect(await system.computer.findUnique({ where: { id: computer.id } })).toMatchObject({
      scopeKey: `retired:${computer.id}`,
      memberBotId: null,
      providerRef,
    });
    expect(jobs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({ computerId: computer.id }),
      }),
    );
  });

  it("does not let a running computer's later save bring the deleted bot's folder back", async () => {
    await deleteAccount(ids.leaver);
    const legacy = await system.computer.findUniqueOrThrow({
      where: { homeKey: legacyTeamHomeKey(ids.sharedSpace) },
    });
    const stale = fakeSandbox([
      `bots/${ids.leaverBot}/old.txt`,
      `.browser-profiles/${teamBrowserProfileName(ids.leaverBot)}/Cookies`,
      `bots/${ids.stayerBot}/work.txt`,
      "shared/plan.txt",
    ]);

    await runAsSystem("account deletion test", () =>
      checkpointAndRecordComputerWorkspace(
        { prisma, sandbox: stale as unknown as SandboxProvider, home },
        legacy,
        { id: "sb", botId: legacy.homeKey, kind: "e2b", providerRef: "sb" },
        context,
      ),
    );

    expect(await storedFiles(legacy.homeKey)).toEqual(
      [`bots/${ids.stayerBot}/work.txt`, "shared/plan.txt"].sort(),
    );
  });

  it("keeps a space someone else joined while the account was being deleted", async () => {
    // The stayer joins after deletion has decided the space was the leaver's alone.
    sandbox.beforeDestroy = async (providerRef) => {
      if (providerRef !== `sb-solo-${suffix}`) return;
      await system.spaceMember.create({
        data: {
          id: `${ids.soloSpace}-joined`,
          spaceId: ids.soloSpace,
          organizationId: ids.sharedOrg,
          userId: ids.stayer,
          role: "member",
          createdAt: new Date(),
        },
      });
      // Until the deletion settles, the new member cannot add content it would tear down.
      await expect(
        prisma.$transaction((tx) =>
          lockSpaceForContentCreation(tx, { spaceId: ids.soloSpace, userId: ids.stayer }),
        ),
      ).rejects.toThrow(SpaceDeletionInProgressError);
    };

    await deleteAccount(ids.leaver);

    expect(await system.space.findUnique({ where: { id: ids.soloSpace } })).toMatchObject({
      deletingAt: null,
      deletionClaimId: null,
    });
    expect(
      await system.spaceMember.findUnique({ where: { id: `${ids.soloSpace}-joined` } }),
    ).not.toBeNull();
    // The leaver's bot and computer there still go.
    expect(await system.bot.findUnique({ where: { id: ids.soloBot } })).toBeNull();
    expect(sandbox.destroyed).toContain(`sb-solo-${suffix}`);
  });

  it("releases its claim on a space someone joined before a failed attempt", async () => {
    sandbox.failDestroy.add(`sb-dedicated-${suffix}`);
    sandbox.beforeDestroy = async (providerRef) => {
      if (providerRef !== `sb-dedicated-${suffix}`) return;
      await system.spaceMember.upsert({
        where: { id: `${ids.soloSpace}-joined` },
        update: {},
        create: {
          id: `${ids.soloSpace}-joined`,
          spaceId: ids.soloSpace,
          organizationId: ids.sharedOrg,
          userId: ids.stayer,
          role: "member",
          createdAt: new Date(),
        },
      });
    };
    await expect(deleteAccount(ids.leaver)).rejects.toThrow("provider unavailable");
    sandbox.failDestroy.clear();
    // The retry may run on the previous release, which finds its claims by this exact token.
    expect(await system.space.findUnique({ where: { id: ids.soloSpace } })).toMatchObject({
      deletionClaimId: `account-deletion:${ids.leaver}`,
    });

    await deleteAccount(ids.leaver);

    expect(await system.space.findUnique({ where: { id: ids.soloSpace } })).toMatchObject({
      deletingAt: null,
      deletionClaimId: null,
    });
  });

  it("waits for another deletion of a leaving space, and takes over once it is stale", async () => {
    await system.space.update({
      where: { id: ids.soloSpace },
      data: { deletingAt: new Date(), deletionClaimId: "another-deletion" },
    });
    await expect(deleteAccount(ids.leaver)).rejects.toThrow(SpaceDeletionInProgressError);

    await system.space.update({
      where: { id: ids.soloSpace },
      data: { deletingAt: new Date(Date.now() - 60 * 60_000) },
    });
    await deleteAccount(ids.leaver);

    expect(await system.space.findUnique({ where: { id: ids.soloSpace } })).toBeNull();
  });

  it("fails and retries when the other member's stored home cannot be saved", async () => {
    const legacyKey = legacyTeamHomeKey(ids.sharedSpace);
    const put = storage.put.bind(storage);
    storage.put = async () => {
      throw new Error("bucket unavailable");
    };
    await expect(deleteAccount(ids.leaver)).rejects.toThrow("bucket unavailable");
    storage.put = put;
    expect(await storedFiles(legacyKey)).toContain(`bots/${ids.leaverBot}/old.txt`);

    await deleteAccount(ids.leaver);

    expect(await storedFiles(legacyKey)).toEqual(
      [
        `.browser-profiles/${teamBrowserProfileName(ids.stayerBot)}/Cookies`,
        `bots/${ids.stayerBot}/work.txt`,
        "shared/plan.txt",
      ].sort(),
    );
  });
});

function fixtureIds(suffix: string) {
  const ids = {
    leaver: `acct-del-leaver-${suffix}`,
    stayer: `acct-del-stayer-${suffix}`,
    personalOrg: `acct-del-personal-${suffix}`,
    sharedOrg: `acct-del-shared-${suffix}`,
    personalSpace: `acct-del-personal-space-${suffix}`,
    sharedSpace: `acct-del-shared-space-${suffix}`,
    soloSpace: `acct-del-solo-space-${suffix}`,
    personalBot: `acctdelpersonal${suffix.replace(/[^a-z0-9]/g, "")}`,
    dedicatedBot: `acctdeldedicated${suffix.replace(/[^a-z0-9]/g, "")}`,
    soloBot: `acctdelsolo${suffix.replace(/[^a-z0-9]/g, "")}`,
    leaverBot: `acctdelleaver${suffix.replace(/[^a-z0-9]/g, "")}`,
    stayerBot: `acctdelstayer${suffix.replace(/[^a-z0-9]/g, "")}`,
  };
  return {
    ...ids,
    spaces: [ids.personalSpace, ids.sharedSpace, ids.soloSpace],
    bots: [ids.personalBot, ids.dedicatedBot, ids.soloBot, ids.leaverBot, ids.stayerBot],
  };
}

/** A provider that records destroys and runs folder commands as a no-op. */
function fakeSandbox(exportedPaths: string[] = []) {
  const destroyed: string[] = [];
  const failDestroy = new Set<string>();
  return {
    destroyed,
    failDestroy,
    absent: new Set<string>(),
    destroyAttempts: [] as string[],
    beforeDestroy: undefined as ((providerRef: string) => Promise<void>) | undefined,
    assertDestroyConnection: undefined as ((computer: ComputerRef) => Promise<void>) | undefined,
    async destroy(computer: ComputerRef) {
      this.destroyAttempts.push(computer.providerRef);
      await this.beforeDestroy?.(computer.providerRef);
      if (failDestroy.has(computer.providerRef)) throw new Error("provider unavailable");
      if (this.absent.has(computer.providerRef)) return;
      this.absent.add(computer.providerRef);
      destroyed.push(computer.providerRef);
    },
    async releaseScreen() {},
    async *execute() {
      yield { type: "exit" as const, code: 0 };
    },
    async *exportWorkspace(): AsyncGenerator<PortableFile> {
      for (const filePath of exportedPaths)
        yield { path: filePath, content: Buffer.from(filePath), executable: false };
    },
  };
}

function memoryRing() {
  const keys: SpaceKeyRecord[] = [];
  const store: SpaceKeyStore = {
    forSpace: async (spaceId) => keys.filter((row) => row.spaceId === spaceId),
    byId: async (id) => keys.find((row) => row.id === id),
    insert: async (record) => {
      keys.push(record);
      return record;
    },
    rowContext: async () => undefined,
    sampleByMasterKey: async () => [],
  };
  return new ContentKeyRing(new LocalKeyProvider([{ id: "k1", key: randomBytes(32) }]), store);
}

async function staged(files: readonly string[]) {
  const dir = await mkdtemp(path.join(tmpdir(), "rakazo-account-delete-staging-"));
  for (const name of files) {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await writeFile(path.join(dir, name), name);
  }
  return dir;
}
