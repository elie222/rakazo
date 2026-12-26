import { createHash, randomBytes } from "node:crypto";
import { createRouterClient } from "@orpc/server";
import { readPublicTask } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { BOT_AVATAR_FILE_PATH } from "@rakazo/contracts";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  answerRunInput,
  asSystem,
  createDb,
  createGroupRepos,
  createRepos,
  createThreadEvents,
  createThreadMessageInTransaction,
  crossSpaceCommunicationAllowed,
  getBotAccess,
  IsolationError,
  listRunApprovalRules,
  lockSpaceSettings,
  removeSpaceMember,
  runAsTenant,
  setBotAccess,
} from "@rakazo/db";
import { MarkdownMemoryStore } from "@rakazo/memory";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  deleteArtifactFamily,
  findClientArtifact,
  listArtifactVersions,
  listSpaceArtifacts,
} from "../content/artifacts.js";
import { querySpaceSearch } from "../content/search.js";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";
import { mountBotAvatarFiles } from "./bot-avatar-file.js";

const runtimeUrl = process.env.DATABASE_URL;
const migrationUrl = process.env.DATABASE_MIGRATION_URL;
const enabled =
  process.env.VERIFY_DATABASE && runtimeUrl && migrationUrl && runtimeUrl !== migrationUrl;

const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";

describe.skipIf(!enabled)("per-bot access control & edit roles (PostgreSQL)", () => {
  const suffix = randomBytes(4).toString("hex");
  const orgId = `access-org-${suffix}`;
  const spaceA = `access-space-a-${suffix}`;
  const spaceB = `access-space-b-${suffix}`;
  const alice = `access-alice-${suffix}`; // owner of Space A, member of Space B
  const bob = `access-bob-${suffix}`; // member of Space A, owner of Space B
  const carol = `access-carol-${suffix}`; // member of Space A only
  const dave = `access-dave-${suffix}`; // outsider (not in Space A)

  let ownerDb: ReturnType<typeof createDb>;
  let appDb: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let db: PrismaClient;

  const jobs = {
    cancel: vi.fn(),
    enqueue: vi.fn(),
    enqueueIn: vi.fn(),
    enqueueManyIn: vi.fn(),
    cancelIn: vi.fn(),
    close: vi.fn(),
  };
  const artifactsStore = {
    put: vi.fn(async () => ({ id: `stored-${suffix}` })),
    remove: vi.fn(async () => undefined),
  };

  const actor = (userId: string, spaceId = spaceA): Actor => ({
    spaceId,
    userId,
    email: `${userId}@rakazo.test`,
    isDeploymentOwner: false,
  });

  const as = (userId: string, spaceId = spaceA) =>
    createRouterClient(
      createRouter({
        prisma: db,
        env: {},
        events: createThreadEvents(db),
        memory: new MarkdownMemoryStore(db),
        jobs,
        artifacts: artifactsStore,
        memoryProviders: { resolve: vi.fn(async () => null) },
      } as unknown as RouterDeps),
      { context: { actor: actor(userId, spaceId) } },
    );

  async function seedUser(id: string) {
    await system.user.create({
      data: {
        id,
        name: id,
        email: `${id}@rakazo.test`,
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });
    await system.member.create({
      data: {
        id: `orgmem-${id}`,
        organizationId: orgId,
        userId: id,
        role: id === alice ? "owner" : "member",
        createdAt: new Date(),
      },
    });
  }

  async function seedBot(
    id: string,
    opts: {
      spaceId?: string;
      userId?: string;
      name?: string;
      computerScope?: "team" | "dedicated";
      conversationMode?: "shared" | "private";
      color?: string;
    } = {},
  ) {
    const sid = opts.spaceId ?? spaceA;
    const uid = opts.userId ?? alice;
    const scope = opts.computerScope ?? "dedicated";
    const computerId = `comp-${id}`;
    await system.computer.create({
      data: {
        id: computerId,
        spaceId: sid,
        userId: uid,
        kind: "e2b",
        scope,
        scopeKey: scope === "team" ? `team:${sid}` : `bot:${id}`,
        homeKey: `home-${id}`,
        state: "stopped",
      },
    });
    await system.bot.create({
      data: {
        id,
        spaceId: sid,
        userId: uid,
        name: opts.name ?? id,
        color: opts.color ?? "#3b82f6",
        computerId,
        conversationMode: opts.conversationMode ?? "shared",
      },
    });
    const thread = await system.thread.create({
      data: {
        id: `thread-${id}`,
        spaceId: sid,
        botId: id,
        userId: uid,
      },
    });
    return { botId: id, threadId: thread.id, computerId };
  }

  beforeAll(async () => {
    ownerDb = createDb(migrationUrl!);
    appDb = createDb(runtimeUrl!);
    system = asSystem(ownerDb.prisma, "bot-access test seed");
    db = appDb.prisma;

    await system.organization.create({
      data: { id: orgId, name: "Access Org", slug: orgId, createdAt: new Date() },
    });
    for (const userId of [alice, bob, carol, dave]) await seedUser(userId);

    for (const [sid, name] of [
      [spaceA, "Space A"],
      [spaceB, "Space B"],
    ] as const) {
      await system.space.create({
        data: { id: sid, organizationId: orgId, name, isDefault: sid === spaceA },
      });
    }
    await system.spaceMember.createMany({
      data: [
        {
          id: `sm-a-alice-${suffix}`,
          spaceId: spaceA,
          organizationId: orgId,
          userId: alice,
          role: "owner",
          createdAt: new Date(),
        },
        {
          id: `sm-a-bob-${suffix}`,
          spaceId: spaceA,
          organizationId: orgId,
          userId: bob,
          role: "member",
          createdAt: new Date(),
        },
        {
          id: `sm-a-carol-${suffix}`,
          spaceId: spaceA,
          organizationId: orgId,
          userId: carol,
          role: "member",
          createdAt: new Date(),
        },
        {
          id: `sm-b-bob-${suffix}`,
          spaceId: spaceB,
          organizationId: orgId,
          userId: bob,
          role: "owner",
          createdAt: new Date(),
        },
        {
          id: `sm-b-alice-${suffix}`,
          spaceId: spaceB,
          organizationId: orgId,
          userId: alice,
          role: "member",
          createdAt: new Date(),
        },
      ],
    });
  });

  afterAll(async () => {
    await system.organization.deleteMany({ where: { id: orgId } });
    await system.user.deleteMany({ where: { id: { in: [alice, bob, carol, dave] } } });
    await appDb.prisma.$disconnect();
    await appDb.pool.end();
    await ownerDb.prisma.$disconnect();
    await ownerDb.pool.end();
  });

  it("enforces bot_members RLS, composite FK, and cascade on Space member removal", async () => {
    const { botId } = await seedBot(`bot-rls-${suffix}`);
    await runAsTenant(actor(alice, spaceA), () =>
      setBotAccess(db, actor(alice, spaceA), {
        botId,
        access: "selected",
        members: [{ userId: carol, role: "user" }],
      }),
    );

    // Tenant in Space B cannot see Space A's bot_members rows under RLS.
    const crossSpaceRows = await runAsTenant(actor(bob, spaceB), () =>
      db.botMember.findMany({ where: { botId } }),
    );
    expect(crossSpaceRows).toEqual([]);

    // Composite FK rejects adding an outsider (dave is not in Space A).
    await expect(
      system.botMember.create({
        data: { spaceId: spaceA, botId, userId: dave, role: "user" },
      }),
    ).rejects.toThrow();

    // Cascade delete when a Space member is removed.
    const tempUser = `access-temp-${suffix}`;
    await seedUser(tempUser);
    await system.spaceMember.createMany({
      data: [
        {
          id: `sm-a-temp-${suffix}`,
          spaceId: spaceA,
          organizationId: orgId,
          userId: tempUser,
          role: "member",
          createdAt: new Date(),
        },
      ],
      skipDuplicates: true,
    });
    await system.botActionApprovalRule.create({
      data: {
        spaceId: spaceA,
        botId,
        userId: tempUser,
        effect: "always_allow",
        matchKind: "site",
        matchValue: "*",
      },
    });
    await runAsTenant(actor(alice, spaceA), () =>
      setBotAccess(db, actor(alice, spaceA), {
        botId,
        access: "selected",
        members: [
          { userId: carol, role: "user" },
          { userId: tempUser, role: "editor" },
        ],
      }),
    );
    await removeSpaceMember(
      { prisma: system, jobs },
      { spaceId: spaceA, userId: alice, memberUserId: tempUser },
    );
    const remaining = await system.botMember.findMany({ where: { botId } });
    expect(remaining.map((r) => r.userId)).toEqual([carol]);
    expect(await system.botActionApprovalRule.count({ where: { userId: tempUser } })).toBe(0);
    await system.user.deleteMany({ where: { id: tempUser } });
  });

  it("keeps each member's approval rules for a shared bot to that member and that bot", async () => {
    const { botId } = await seedBot(`bot-rules-${suffix}`);
    const { botId: otherBot } = await seedBot(`bot-rules-other-${suffix}`);
    const { approvalRules: bobs } = as(bob);
    const { approvalRules: carols } = as(carol);
    const everySite = { matchKind: "site", matchValue: "*" } as const;
    const runRules = (userId: string, id = botId) =>
      runAsTenant(actor(userId), () =>
        listRunApprovalRules(db, { userId, spaceId: spaceA, botId: id }),
      );

    // A double submit and a change of mind each leave one rule.
    await runAsTenant(actor(bob), async () => {
      await Promise.all(
        [1, 2].map(() => bobs.set({ scope: { botId }, effect: "require_approval", ...everySite })),
      );
      await bobs.set({ scope: { botId }, effect: "always_allow", ...everySite });
    });
    const [rule, ...others] = await runRules(bob);
    expect(rule).toMatchObject({ effect: "always_allow", forBot: true });
    expect(others).toEqual([]);
    expect(await runRules(bob, otherBot)).toEqual([]);
    expect(await runRules(carol)).toEqual([]);
    expect(await runAsTenant(actor(bob), () => bobs.list({ scope: "account" }))).toEqual([]);

    // Another member neither sees nor removes it; nor does removing it through another bot work.
    await runAsTenant(actor(carol), async () => {
      expect(await carols.list({ scope: { botId } })).toEqual([]);
      await carols.remove({ scope: { botId }, id: rule!.id });
    });
    await runAsTenant(actor(bob), () => bobs.remove({ scope: { botId: otherBot }, id: rule!.id }));
    expect(await runRules(bob)).toHaveLength(1);

    // Someone the bot is not shared with, or acting in another Space, cannot reach its rules.
    await runAsTenant(actor(alice), () =>
      setBotAccess(db, actor(alice), {
        botId,
        access: "selected",
        members: [{ userId: bob, role: "user" }],
      }),
    );
    for (const [userId, spaceId] of [
      [carol, spaceA],
      [bob, spaceB],
    ] as const) {
      const { approvalRules } = as(userId, spaceId);
      await runAsTenant(actor(userId, spaceId), async () => {
        await expect(approvalRules.list({ scope: { botId } })).rejects.toThrow();
        await expect(
          approvalRules.set({ scope: { botId }, effect: "always_allow", ...everySite }),
        ).rejects.toThrow();
      });
    }

    await system.bot.delete({ where: { id: botId } });
    expect(await system.botActionApprovalRule.count({ where: { botId } })).toBe(0);
  });

  it("copies the member's rules to a duplicate, and only those that ask or block to a bot's own bot", async () => {
    const { botId } = await seedBot(`bot-copy-rules-${suffix}`);
    const row = { spaceId: spaceA, botId, matchKind: "tool" };
    await system.botActionApprovalRule.createMany({
      data: [
        { ...row, userId: alice, effect: "deny", matchValue: "shell" },
        { ...row, userId: alice, effect: "always_allow", matchValue: "send_email" },
        { ...row, userId: bob, effect: "deny", matchValue: "write_file" },
      ],
    });
    const child = await runAsTenant(actor(alice), () =>
      createRepos(db).createBot(actor(alice), {
        name: "Child",
        description: "",
        instructions: "",
        notifyOnFinish: false,
        parentBotId: botId,
      }),
    );
    expect(
      await system.botActionApprovalRule.findMany({ where: { botId: child.id } }),
    ).toMatchObject([{ userId: alice, effect: "deny", matchValue: "shell" }]);

    const copy = await runAsTenant(actor(alice), () => as(alice).bots.duplicate({ botId }));
    expect(
      await system.botActionApprovalRule.findMany({
        where: { botId: copy.id },
        orderBy: { effect: "asc" },
      }),
    ).toMatchObject([
      { userId: alice, effect: "always_allow", matchValue: "send_email" },
      { userId: alice, effect: "deny", matchValue: "shell" },
    ]);
  });

  it("enforces group-chat (including archived), Team Computer, and bot-to-bot rules", async () => {
    const { botId: b1 } = await seedBot(`bot-grp1-${suffix}`);
    const { botId: b2 } = await seedBot(`bot-grp2-${suffix}`);
    const { botId: teamBot } = await seedBot(`bot-team-${suffix}`, { computerScope: "team" });

    // Team Computer blocks restricting to selected people.
    await expect(
      runAsTenant(actor(alice), () =>
        setBotAccess(db, actor(alice), { botId: teamBot, access: "selected", members: [] }),
      ),
    ).rejects.toThrow(/Team Computer/);

    // Reverse check: attaching Team Computer to a selected bot fails.
    await runAsTenant(actor(alice), () =>
      setBotAccess(db, actor(alice), { botId: b1, access: "selected", members: [] }),
    );
    const repos = createRepos(db);
    await expect(
      runAsTenant(actor(alice), () => repos.setBotComputer(actor(alice), b1, "team")),
    ).rejects.toThrow(/Team Computer/);

    // Bot-to-bot messaging rejects restricted sender or recipient.
    expect(await crossSpaceCommunicationAllowed(system, b1, b2)).toBe(false);
    expect(await crossSpaceCommunicationAllowed(system, b2, b1)).toBe(false);

    // Group creation rejects a selected bot.
    const groupRepos = createGroupRepos(db);
    await expect(
      runAsTenant(actor(alice), () =>
        groupRepos.createGroup(actor(alice), { name: "G", botIds: [b1, b2] }),
      ),
    ).rejects.toThrow(/group chats/);

    // Switching back to space allows group creation, and even archiving the group still blocks restricting.
    await runAsTenant(actor(alice), () =>
      setBotAccess(db, actor(alice), { botId: b1, access: "space", spaceRole: "editor" }),
    );
    const group = await runAsTenant(actor(alice), () =>
      groupRepos.createGroup(actor(alice), { name: "G", botIds: [b1, b2] }),
    );
    await runAsTenant(actor(alice), () => groupRepos.archiveGroup(actor(alice), group.id));
    await expect(
      runAsTenant(actor(alice), () =>
        setBotAccess(db, actor(alice), { botId: b1, access: "selected", members: [] }),
      ),
    ).rejects.toThrow(/group chats/);
  });

  it("enforces edit roles, manage-access boundaries, and private-mode edit guard", async () => {
    const { botId } = await seedBot(`bot-roles-${suffix}`);
    const { botId: privBot } = await seedBot(`bot-priv-${suffix}`, {
      conversationMode: "private",
    });

    // Private-mode invariant: even with default access="space" & spaceRole="editor", bob cannot edit.
    const privViewBob = await as(bob).bots.get({ botId: privBot });
    expect(privViewBob.canEdit).toBe(false);
    expect(privViewBob.canManageAccess).toBe(false);
    await expect(as(bob).bots.update({ botId: privBot, name: "Hacked" })).rejects.toThrow();

    // Shared bot with spaceRole = "user": bob can view, cannot edit or archive.
    await as(alice).bots.setAccess({ botId, access: "space", spaceRole: "user" });
    const userView = await as(bob).bots.get({ botId });
    expect(userView.canEdit).toBe(false);
    expect(userView.canManageAccess).toBe(false);
    await expect(as(bob).bots.update({ botId, name: "Nope" })).rejects.toThrow();
    await expect(as(bob).bots.archive({ botId })).rejects.toThrow();

    // Selected bot: bob as editor can edit settings, cannot manage access or archive; carol cannot view.
    await as(alice).bots.setAccess({
      botId,
      access: "selected",
      members: [{ userId: bob, role: "editor" }],
    });
    const editorView = await as(bob).bots.get({ botId });
    expect(editorView.canEdit).toBe(true);
    expect(editorView.canManageAccess).toBe(false);
    const renamed = await as(bob).bots.update({ botId, name: "Renamed by Editor" });
    expect(renamed.name).toBe("Renamed by Editor");
    await expect(as(bob).bots.getAccess({ botId })).rejects.toThrow();
    await expect(as(bob).bots.archive({ botId })).rejects.toThrow();

    // Carol is not in bot_members -> NOT_FOUND.
    await expect(as(carol).bots.get({ botId })).rejects.toThrow();
    await expect(
      runAsTenant(actor(carol), () => getBotAccess(db, actor(carol), botId)),
    ).rejects.toBeInstanceOf(IsolationError);
  });

  it("enforces visibility across multi-Space nav, avatars, search, artifacts, and revocation", async () => {
    const token = `secretword${suffix}`;
    const { botId: restrictedA, threadId: threadA } = await seedBot(`bot-vis-a-${suffix}`, {
      spaceId: spaceA,
      userId: alice,
      name: `Alpha ${token}`,
      color: TINY_PNG_DATA_URL,
    });
    const { botId: restrictedB } = await seedBot(`bot-vis-b-${suffix}`, {
      spaceId: spaceB,
      userId: bob,
      name: `Beta ${token}`,
    });
    await runAsTenant(actor(alice, spaceA), () =>
      setBotAccess(db, actor(alice, spaceA), {
        botId: restrictedA,
        access: "selected",
        members: [{ userId: bob, role: "user" }],
      }),
    );
    await runAsTenant(actor(bob, spaceB), () =>
      setBotAccess(db, actor(bob, spaceB), {
        botId: restrictedB,
        access: "selected",
        members: [],
      }),
    );

    // Multi-Space listSpaceBotsForSpaces: alice owns Space A (sees restrictedA) but is member of Space B (does NOT see restrictedB).
    const repos = createRepos(system);
    const aliceMulti = await repos.listSpaceBotsForSpaces([spaceA, spaceB], alice);
    expect(aliceMulti.map((b) => b.id)).toContain(restrictedA);
    expect(aliceMulti.map((b) => b.id)).not.toContain(restrictedB);

    // Avatar endpoint: bob (member) gets 200, carol (non-member) gets 404.
    const app = new Hono();
    let currentUser: string | undefined;
    mountBotAvatarFiles(app, db, async () => currentUser);
    const version = createHash("sha256").update(TINY_PNG_DATA_URL).digest("hex").slice(0, 32);
    const avatarPath = `${BOT_AVATAR_FILE_PATH}/${spaceA}/${restrictedA}/${version}`;
    currentUser = bob;
    expect((await app.request(avatarPath)).status).toBe(200);
    const cached = { headers: { "if-none-match": `"${version}"` } };
    expect((await app.request(avatarPath, cached)).status).toBe(304);
    const smallPath = `${BOT_AVATAR_FILE_PATH}/${spaceA}/${restrictedA}/small`;
    expect((await app.request(smallPath)).headers.get("content-type")).toBe("image/jpeg");
    currentUser = carol;
    expect((await app.request(avatarPath, cached)).status).toBe(404);
    expect((await app.request(smallPath)).status).toBe(404);

    // Seed message, artifact, routine, and public task on restrictedA.
    await system.$transaction((tx) =>
      createThreadMessageInTransaction(tx, {
        threadId: threadA,
        role: "user",
        authorUserId: alice,
        blocks: [{ kind: "text", text: `Message with ${token}` }],
      }),
    );
    const artifact = await system.artifact.create({
      data: {
        id: `art-${suffix}`,
        spaceId: spaceA,
        userId: alice,
        botId: restrictedA,
        name: `file-${token}.txt`,
        mimeType: "text/plain",
        size: 12,
        storageKey: `key-${suffix}`,
        hash: `hash-${suffix}`,
        version: 1,
      },
    });
    const botlessArtifact = await system.artifact.create({
      data: {
        id: `art-botless-${suffix}`,
        spaceId: spaceA,
        userId: alice,
        botId: null,
        name: `botless-${suffix}.txt`,
        mimeType: "text/plain",
        size: 10,
        storageKey: `key-botless-${suffix}`,
        hash: `hash-botless-${suffix}`,
        version: 1,
      },
    });
    await system.routine.create({
      data: {
        id: `rout-${suffix}`,
        spaceId: spaceA,
        botId: restrictedA,
        userId: alice,
        name: `Routine ${token}`,
        prompt: `Check ${token}`,
        crons: ["0 9 * * *"],
        timezone: "UTC",
      },
    });

    // Search: carol gets 0 hits for restrictedA; bob gets hits.
    const carolHits = await runAsTenant(actor(carol), () =>
      querySpaceSearch(db, actor(carol), token),
    );
    expect(carolHits).toEqual([]);
    const bobHits = await runAsTenant(actor(bob), () => querySpaceSearch(db, actor(bob), token));
    expect(bobHits.length).toBeGreaterThan(0);

    // Artifacts: carol cannot list/read/versions/delete restrictedA's artifact, but still sees botless artifact.
    const carolArtifacts = await runAsTenant(actor(carol), () =>
      listSpaceArtifacts({ prisma: db }, actor(carol), {}),
    );
    expect(carolArtifacts.items.map((i) => i.id)).not.toContain(artifact.id);
    expect(carolArtifacts.items.map((i) => i.id)).toContain(botlessArtifact.id);
    await expect(
      runAsTenant(actor(carol), () =>
        findClientArtifact(db, actor(carol), { artifactId: artifact.id }),
      ),
    ).rejects.toBeInstanceOf(IsolationError);
    await expect(
      runAsTenant(actor(carol), () =>
        listArtifactVersions({ prisma: db }, actor(carol), { familyId: artifact.id }),
      ),
    ).rejects.toBeInstanceOf(IsolationError);
    await expect(
      runAsTenant(actor(carol), () =>
        deleteArtifactFamily({ prisma: db, artifacts: artifactsStore as never }, actor(carol), {
          familyId: artifact.id,
        }),
      ),
    ).rejects.toBeInstanceOf(IsolationError);

    await expect(as(carol).artifacts.removeMany({ artifactIds: [artifact.id] })).resolves.toEqual({
      readOnlyIds: [],
    });
    await expect(
      as(bob).artifacts.removeMany({
        artifactIds: [artifact.id, botlessArtifact.id, botlessArtifact.id],
      }),
    ).resolves.toEqual({ readOnlyIds: [artifact.id] });
    expect(await system.artifact.findUnique({ where: { id: artifact.id } })).not.toBeNull();
    expect(await system.artifact.findUnique({ where: { id: botlessArtifact.id } })).toBeNull();

    // Revocation: create a task owned by bob on restrictedA, verify bob can read it, then revoke bob -> null.
    const task = await system.task.create({
      data: {
        id: `task-${suffix}`,
        spaceId: spaceA,
        botId: restrictedA,
        threadId: threadA,
        userId: bob,
        prompt: "hi",
        status: "completed",
      },
    });
    const beforeRevoke = await runAsTenant(actor(bob), () =>
      readPublicTask(db, { taskId: task.id, userId: bob, spaceId: spaceA }),
    );
    expect(beforeRevoke?.id).toBe(task.id);

    await as(alice).bots.setAccess({ botId: restrictedA, access: "selected", members: [] });
    const afterRevoke = await runAsTenant(actor(bob), () =>
      readPublicTask(db, { taskId: task.id, userId: bob, spaceId: spaceA }),
    );
    expect(afterRevoke).toBeNull();
  });

  describe("a bot's rules beside other writers", () => {
    const command = { matchKind: "command", matchValue: "git push" } as const;

    /** Waits until a session waits for a lock `pid` holds, and names that session. */
    const blockedBy = (pid: number) =>
      vi.waitFor(async () => {
        const { rows } = await ownerDb.pool.query<{ pid: number }>(
          "SELECT pid FROM pg_stat_activity WHERE pg_blocking_pids(pid) @> ARRAY[$1::int]",
          [pid],
        );
        if (!rows[0]) throw new Error(`Nothing waits for ${pid}`);
        return rows[0].pid;
      }, 4000);

    /** Another writer's transaction, which commits once `work` is through. */
    const writer = (work: (tx: Prisma.TransactionClient, pid: number) => Promise<void>) =>
      system.$transaction(
        async (tx) => {
          const [{ pid }] = await tx.$queryRaw<[{ pid: number }]>`SELECT pg_backend_pid() AS pid`;
          await work(tx, pid);
        },
        { timeout: 15_000 },
      );

    it("locks the bot before the member, as sharing it does", async () => {
      const { botId } = await seedBot(`lock-share-${suffix}`);
      let saved: Promise<unknown> | undefined;
      let shared: Promise<unknown> | undefined;
      await writer(async (tx, pid) => {
        await lockSpaceSettings(tx, { spaceId: spaceA, userId: carol });
        saved = runAsTenant(actor(carol), () =>
          as(carol).approvalRules.set({ scope: { botId }, effect: "deny", ...command }),
        );
        const saving = await blockedBy(pid);
        shared = as(alice).bots.setAccess({
          botId,
          access: "selected",
          members: [{ userId: carol, role: "user" }],
        });
        await blockedBy(saving);
      });
      await Promise.all([saved, shared]);
      expect(await system.botActionApprovalRule.count({ where: { botId, userId: carol } })).toBe(1);
      expect(await system.botMember.count({ where: { botId, userId: carol } })).toBe(1);
    });

    it("copies them without waiting for a member's settings, which lock the user next", async () => {
      const { botId } = await seedBot(`lock-copy-${suffix}`);
      await system.botActionApprovalRule.create({
        data: { spaceId: spaceA, botId, userId: alice, effect: "deny", ...command },
      });
      let copied: Promise<{ id: string }> | undefined;
      await writer(async (tx, pid) => {
        await lockSpaceSettings(tx, { spaceId: spaceA, userId: alice });
        copied = runAsTenant(actor(alice), () => as(alice).bots.duplicate({ botId }));
        await Promise.race([copied, blockedBy(pid)]);
        await tx.$queryRaw`SELECT id FROM "user" WHERE id = ${alice} FOR UPDATE`;
      });
      const { id } = await copied!;
      expect(await system.botActionApprovalRule.count({ where: { botId: id } })).toBe(1);
    });

    it("answers a card after the run is free, before it locks the member", async () => {
      const { botId, threadId } = await seedBot(`lock-answer-${suffix}`);
      const scope = { spaceId: spaceA, botId, threadId, userId: alice };
      const task = await system.task.create({
        data: { ...scope, prompt: "Push it", status: "waiting_input" },
      });
      const run = await system.run.create({
        data: { ...scope, taskId: task.id, status: "waiting_input", trigger: "user" },
      });
      const effect = await system.externalEffect.create({
        data: {
          spaceId: spaceA,
          runId: run.id,
          kind: "shell",
          request: { command: "git push" },
          status: "intended",
          idempotencyKey: `lock-answer-${suffix}`,
        },
      });
      const { id: messageId } = await system.$transaction((tx) =>
        createThreadMessageInTransaction(tx, {
          threadId,
          botId,
          runId: run.id,
          role: "bot",
          blocks: [
            {
              kind: "ask",
              text: "Allow git push?",
              status: "pending",
              approvalEffectId: effect.id,
              actions: [
                { id: "allow", label: "Allow once" },
                { id: "always", label: "Always allow git push" },
                { id: "deny", label: "Deny" },
              ],
            },
          ],
        }),
      );
      let answered: ReturnType<typeof answerRunInput> | undefined;
      await writer(async (tx, pid) => {
        await tx.$queryRaw`SELECT id FROM runs WHERE id = ${run.id} FOR UPDATE`;
        answered = runAsTenant(actor(alice), () =>
          answerRunInput(db, {
            spaceId: spaceA,
            threadId,
            runId: run.id,
            messageId,
            answer: "always",
            answeredByUserId: alice,
          }),
        );
        await blockedBy(pid);
        await lockSpaceSettings(tx, { spaceId: spaceA, userId: alice });
      });
      expect(await answered).not.toBeNull();
      expect(
        await system.userActionApprovalRule.count({ where: { userId: alice, ...command } }),
      ).toBe(1);
    });
  });

  it("requires organization management as well as ownership of the Space", async () => {
    const { botId } = await seedBot(`admin-${suffix}`, {
      spaceId: spaceB,
      userId: bob,
      conversationMode: "private",
    });
    const owner = as(bob, spaceB).bots;
    const before = await owner.getAccess({ botId });
    expect(before.organizationSharing).toBeUndefined();
    const invite = { botId, userId: carol, expectedUpdatedAt: before.updatedAt };
    await expect(owner.distribute(invite)).rejects.toThrow(/admins/);
    await system.member.update({ where: { id: `orgmem-${bob}` }, data: { role: "admin" } });
    const after = await owner.distribute(invite);
    expect(after.spaceRole).toBe("user");
    expect((await as(carol, spaceB).bots.get({ botId })).canEdit).toBe(false);
    await owner.update({ botId, conversationMode: "shared" });
    await expect(as(carol, spaceB).bots.update({ botId, name: "Changed" })).rejects.toThrow();
  });

  it("distributes a private bot atomically to a colleague without granting edit rights", async () => {
    const { botId } = await seedBot(`distributed-${suffix}`, { conversationMode: "private" });
    const owner = as(alice).bots;
    const access = await owner.setAccess({
      botId,
      access: "selected",
      members: [{ userId: bob, role: "user" }],
    });
    expect(access.organizationSharing?.people.map((p) => p.userId)).toEqual([dave]);
    const invite = { botId, userId: dave, expectedUpdatedAt: access.updatedAt };
    await expect(as(bob).bots.distribute(invite)).rejects.toThrow();
    await expect(owner.distribute({ ...invite, expectedUpdatedAt: "stale" })).rejects.toThrow();
    expect(await system.spaceMember.count({ where: { spaceId: spaceA, userId: dave } })).toBe(0);
    const shared = await owner.distribute(invite);
    expect(shared.members.map((m) => m.userId).sort()).toEqual([bob, dave]);
    const view = await as(dave).bots.get({ botId });
    expect(view).toMatchObject({
      canEdit: false,
      canManageAccess: false,
      conversationMode: "private",
    });
    expect(view.threadId).not.toBe((await owner.get({ botId })).threadId);
    await expect(as(dave).bots.update({ botId, name: "Changed" })).rejects.toThrow();
    await expect(as(carol).bots.get({ botId })).rejects.toThrow();
    await owner.setAccess({ botId, access: "selected", members: [] });
    await expect(as(dave).bots.get({ botId })).rejects.toThrow();
  });
});
