import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { createRouterClient } from "@orpc/server";
import { memberComputerCleanupJob, memberComputerCleanupJobKey } from "@rakazo/adapter-kit";
import {
  createBackgroundJobHandlers,
  FakeSandboxProvider,
  GraphileJobPublisher,
  LocalAgentHomeStore,
  runComputerTarget,
  taskCatalogFromTool,
  waitForRunComputerLease,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import {
  addScreenProxyCapability,
  SCREEN_TARGET_ENDPOINT,
} from "@rakazo/core/node/screen-capability";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  createDb,
  createThreadEvents,
  memberComputerScopeKey,
  removeSpaceMember,
  runAsTenant,
  runsOnComputer,
} from "@rakazo/db";
import { MarkdownMemoryStore } from "@rakazo/memory";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { teachingHoldsChat } from "../bots/taught-skills.js";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";
import { afterSpaceDeparture } from "../spaces/space-departure.js";
import { mountScreenTarget } from "./screen-proxy.js";

const VIEW_URL = "http://127.0.0.1:49152/embed.html?view_only=true";

// The runtime login applies row-level security as a deployment does; the owner login seeds.
const runtimeUrl = process.env.DATABASE_URL;
const migrationUrl = process.env.DATABASE_MIGRATION_URL;
const enabled =
  process.env.VERIFY_DATABASE && runtimeUrl && migrationUrl && runtimeUrl !== migrationUrl;

describe.skipIf(!enabled)("each member's own computer with a private bot (PostgreSQL)", () => {
  const suffix = randomBytes(4).toString("hex");
  const organizationId = `member-pc-org-${suffix}`;
  const spaceId = `member-pc-space-${suffix}`;
  // Alice owns the Space and made the bot; Bob, Carol and Dave are members.
  const alice = `member-pc-alice-${suffix}`;
  const bob = `member-pc-bob-${suffix}`;
  const carol = `member-pc-carol-${suffix}`;
  const dave = `member-pc-dave-${suffix}`;
  const botId = `member-pc-bot-${suffix}`;
  let owner: ReturnType<typeof createDb>;
  let app: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let db: PrismaClient;
  let dataDir: string;
  let botComputerId: string;
  const sandbox = new FakeSandboxProvider();
  const jobs = {
    cancel: vi.fn(async () => undefined),
    enqueue: vi.fn(async () => undefined),
    enqueueIn: vi.fn(async () => undefined),
    enqueueManyIn: vi.fn(async () => undefined),
    cancelIn: vi.fn(async () => undefined),
    close: vi.fn(),
  };

  const actor = (userId: string): Actor => ({
    spaceId,
    userId,
    email: `${userId}@rakazo.test`,
    isDeploymentOwner: false,
  });
  const deps = () =>
    ({
      prisma: db,
      env: {},
      events: createThreadEvents(db),
      memory: new MarkdownMemoryStore(db),
      jobs,
      sandbox,
      home: new LocalAgentHomeStore(dataDir),
      dataDir,
      artifacts: { put: vi.fn(), remove: vi.fn(async () => undefined) },
      memoryProviders: { resolve: vi.fn(async () => null) },
    }) as unknown as RouterDeps;
  const as = (userId: string) =>
    createRouterClient(createRouter(deps()), { context: { actor: actor(userId) } });
  const memberComputer = (userId: string) =>
    system.computer.findUnique({ where: { scopeKey: memberComputerScopeKey(botId, userId) } });
  const fileNames = async (userId: string) =>
    (await as(userId).computer.files({ botId, path: "/" })).map((entry) => entry.path);

  beforeAll(async () => {
    owner = createDb(migrationUrl!);
    app = createDb(runtimeUrl!, { poolMax: 4 });
    system = asSystem(owner.prisma);
    db = app.prisma;
    dataDir = await mkdtemp(join(process.cwd(), ".member-computers-test-"));
    const createdAt = new Date();
    await system.organization.create({
      data: { id: organizationId, name: "Team", slug: organizationId, createdAt },
    });
    await system.space.create({ data: { id: spaceId, organizationId, name: "Team" } });
    for (const [userId, role] of [
      [alice, "owner"],
      [bob, "member"],
      [carol, "member"],
      [dave, "member"],
    ] as const) {
      await system.user.create({
        data: { id: userId, name: userId, email: `${userId}@rakazo.test`, emailVerified: true },
      });
      await system.member.create({
        data: { id: `${userId}-member`, organizationId, userId, role, createdAt },
      });
      await system.spaceMember.create({
        data: { id: `${userId}-space`, spaceId, organizationId, userId, role, createdAt },
      });
    }
    const teamComputer = await system.computer.create({
      data: {
        spaceId,
        userId: alice,
        scope: "team",
        scopeKey: `team:${spaceId}:${alice}`,
        homeKey: `team-${suffix}`,
        kind: "fake",
      },
    });
    botComputerId = teamComputer.id;
    await system.bot.create({
      data: {
        id: botId,
        spaceId,
        userId: alice,
        name: "Scout",
        color: "#000",
        conversationMode: "private",
        computerId: teamComputer.id,
      },
    });
    await system.thread.create({ data: { spaceId, botId, userId: alice } });
  });

  afterAll(async () => {
    if (!owner) return;
    await system.space.deleteMany({ where: { id: spaceId } });
    await system.user.deleteMany({ where: { id: { in: [alice, bob, carol, dave] } } });
    await system.organization.deleteMany({ where: { id: organizationId } });
    await owner.prisma.$disconnect();
    await owner.pool.end();
    await app.prisma.$disconnect();
    await app.pool.end();
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  it("gives each member their own computer, which no other member, the owner or the creator reaches", async () => {
    // Nobody has one until they use it.
    expect(await memberComputer(bob)).toBeNull();
    expect(await as(bob).computer.status({ botId })).toMatchObject({
      state: "stopped",
      mode: "dedicated",
    });
    expect(await fileNames(bob)).toEqual([]);
    expect(await memberComputer(bob)).toBeNull();

    await as(bob).computer.boot({ botId });
    const bobs = await memberComputer(bob);
    expect(bobs).toMatchObject({
      scope: "member",
      userId: bob,
      memberBotId: botId,
      state: "running",
    });
    expect(bobs!.id).not.toBe(botComputerId);
    expect((await as(bob).computer.status({ botId })).computerId).toBe(bobs!.id);
    // Neither the shared Space computer badge nor anyone else's computer shows to Bob.
    expect((await as(bob).computer.status({ botId })).shared).toBeUndefined();

    // Bob's file is on his computer alone.
    await as(bob).computer.takeover({ botId });
    await as(bob).computer.uploadFile({
      botId,
      path: "bob-secret.txt",
      contentBase64: Buffer.from("bob only").toString("base64"),
    });
    expect((await fileNames(bob)).join("\n")).toContain("bob-secret.txt");
    for (const other of [carol, alice]) {
      const status = await as(other).computer.status({ botId });
      expect(status.computerId).not.toBe(bobs!.id);
      expect(status.state).toBe("stopped");
      expect((await fileNames(other)).join("\n")).not.toContain("bob-secret.txt");
      // Their own computer is not running, and Bob's screen is never theirs to take.
      await expect(as(other).computer.takeover({ botId })).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
      // Their own running computer has none of Bob's files either.
      await as(other).computer.boot({ botId });
      expect((await fileNames(other)).join("\n")).not.toContain("bob-secret.txt");
    }
    const carols = await memberComputer(carol);
    const alices = await memberComputer(alice);
    expect(new Set([bobs!.id, carols?.id, alices?.id, botComputerId]).size).toBe(4);
    expect(new Set([bobs!.homeKey, carols?.homeKey, alices?.homeKey]).size).toBe(3);
    // Bob still holds his own screen.
    expect(await memberComputer(bob)).toMatchObject({ controlHolder: "user", controlUserId: bob });
  });

  it("opens a member's screen through the proxy only for the computer it was granted on", async () => {
    const secret = "fake-screen-secret";
    const proxy = new Hono();
    mountScreenTarget(proxy, db, secret);
    const bobs = (await memberComputer(bob))!;
    const { screenGeneration } = await system.bot.findUniqueOrThrow({ where: { id: botId } });
    const open = (computerId: string, computerGeneration: number) => {
      const scope = {
        botId,
        computerId,
        botGeneration: screenGeneration,
        computerGeneration,
        controlLeaseId: null,
      };
      const url = addScreenProxyCapability(VIEW_URL, secret, "https://app.example", scope);
      return proxy.request(SCREEN_TARGET_ENDPOINT, {
        method: "POST",
        headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
        body: JSON.stringify({ path: new URL(url).pathname }),
      });
    };
    expect((await open(bobs.id, bobs.screenGeneration)).status).toBe(200);
    const linked = await system.computer.findUniqueOrThrow({ where: { id: botComputerId } });
    expect((await open(botComputerId, linked.screenGeneration)).status).toBe(403);
  });

  it("holds only the teacher's own chat while they teach on their own computer", async () => {
    const lesson = await system.taughtSkill.create({
      data: { spaceId, botId, userId: bob, goal: "File expenses", status: "recording" },
    });
    const holds = (userId: string) =>
      runAsTenant(actor(userId), () => teachingHoldsChat(db, actor(userId), botId));
    expect(await holds(bob)).toBe(true);
    expect(await holds(carol)).toBe(false);
    await system.taughtSkill.delete({ where: { id: lesson.id } });
  });

  it("keeps a skill a member teaches on their own computer theirs alone, steps and all", async () => {
    const shared = await system.taughtSkill.create({
      data: { spaceId, botId, userId: alice, name: "Shared", goal: "Shared", status: "saved" },
    });
    const lesson = await as(bob).skills.start({ botId, goal: "File my expenses" });
    expect(await system.taughtSkill.findUniqueOrThrow({ where: { id: lesson.id } })).toMatchObject({
      userId: bob,
      memberUserId: bob,
    });
    // Carol teaches on her own computer meanwhile, and neither learns of the other's lesson.
    const carols = await as(carol).skills.start({ botId, goal: "Book my travel" });
    expect((await as(bob).skills.list({ botId })).map((skill) => skill.id)).not.toContain(
      carols.id,
    );
    await as(carol).skills.remove({ skillId: carols.id });
    await as(bob).skills.stop({ skillId: lesson.id });
    // Its draft card lands in Bob's own chat, never the bot's shared one.
    const draftCards = async (threadId: string) =>
      (await system.message.findMany({ where: { threadId }, select: { blocks: true } })).filter(
        (message) => JSON.stringify(message.blocks).includes(lesson.id),
      ).length;
    const bobsChat = await system.thread.findUniqueOrThrow({
      where: { memberBotId_memberUserId: { memberBotId: botId, memberUserId: bob } },
    });
    const sharedChat = await system.thread.findUniqueOrThrow({ where: { botId } });
    expect(await draftCards(bobsChat.id)).toBe(1);
    expect(await draftCards(sharedChat.id)).toBe(0);
    await as(bob).skills.save({ skillId: lesson.id, name: "Expenses" });
    const listed = async (userId: string) =>
      (await as(userId).skills.list({ botId })).map((skill) => skill.id).sort();
    expect(await listed(bob)).toEqual([lesson.id, shared.id].sort());
    // Not the owner, the bot's creator or another member, not even its steps.
    for (const other of [alice, carol]) {
      expect(await listed(other)).toEqual([shared.id]);
      for (const call of [
        () => as(other).skills.get({ skillId: lesson.id }),
        () => as(other).skills.save({ skillId: lesson.id, name: "Mine" }),
        () => as(other).skills.testRun({ skillId: lesson.id }),
        () => as(other).skills.remove({ skillId: lesson.id }),
      ])
        await expect(call()).rejects.toThrow();
      // Row security keeps it from a query that forgets the member filter.
      expect(
        await runAsTenant(actor(other), () => db.taughtSkill.count({ where: { id: lesson.id } })),
      ).toBe(0);
    }
    // A run reaches it only in Bob's own private chat: not Carol's, nor a group's Bob is in.
    const catalog = (userId: string, memberUserId: string | null) =>
      runAsTenant(actor(userId), async () =>
        (
          await taskCatalogFromTool({ prisma: db }, { spaceId, botId, userId, memberUserId })
        ).taughtSkills
          .map((skill) => skill.id)
          .sort(),
      );
    expect(await catalog(bob, bob)).toEqual([lesson.id, shared.id].sort());
    expect(await catalog(carol, carol)).toEqual([shared.id]);
    expect(await catalog(bob, null)).toEqual([shared.id]);
    await system.taughtSkill.deleteMany({ where: { id: { in: [lesson.id, shared.id] } } });
  });

  it("works a private chat's run on its member's computer, and no other chat's on the bot's", async () => {
    const bobChat = await system.thread.findUniqueOrThrow({
      where: { memberBotId_memberUserId: { memberBotId: botId, memberUserId: bob } },
    });
    const run = { botId, threadId: bobChat.id, sourceMessageId: null };
    expect(await runAsTenant(actor(bob), () => runComputerTarget(db, run))).toMatchObject({
      computerId: (await memberComputer(bob))!.id,
      scope: "member",
    });
    // Whoever started it, a run in Bob's chat keeps his computer busy, and no other run does.
    const task = await system.task.create({
      data: { spaceId, botId, threadId: bobChat.id, userId: alice, prompt: "", status: "queued" },
    });
    const bobsRun = await system.run.create({
      data: {
        spaceId,
        botId,
        threadId: bobChat.id,
        taskId: task.id,
        userId: alice,
        status: "running",
        trigger: "routine",
      },
    });
    const bobs = (await memberComputer(bob))!;
    expect(
      await system.run.findMany({ where: runsOnComputer(bobs), select: { id: true } }),
    ).toEqual([{ id: bobsRun.id }]);
    expect(await system.run.count({ where: runsOnComputer((await memberComputer(carol))!) })).toBe(
      0,
    );
    const linked = await system.computer.findUniqueOrThrow({ where: { id: botComputerId } });
    expect(await system.run.count({ where: runsOnComputer(linked) })).toBe(0);
    // Each member's run waiting on their own computer asks only them.
    await system.run.update({
      where: { id: bobsRun.id },
      data: { status: "waiting_takeover", userId: bob },
    });
    const carolChat = await system.thread.findUniqueOrThrow({
      where: { memberBotId_memberUserId: { memberBotId: botId, memberUserId: carol } },
    });
    const carolsRun = await system.run.create({
      data: {
        spaceId,
        botId,
        threadId: carolChat.id,
        taskId: task.id,
        userId: carol,
        status: "waiting_takeover",
        trigger: "chat",
      },
    });
    const asks = async (userId: string) =>
      (await as(userId).computer.status({ botId })).takeoverRequested;
    expect(await asks(bob)).toBe(true);
    expect(await asks(carol)).toBe(true);
    await system.run.delete({ where: { id: carolsRun.id } });
    await system.run.delete({ where: { id: bobsRun.id } });
    const shared = await system.thread.findUniqueOrThrow({ where: { botId } });
    expect(
      await runAsTenant(actor(alice), () =>
        runComputerTarget(db, { botId, threadId: shared.id, sourceMessageId: null }),
      ),
    ).toMatchObject({ computerId: null, scope: null });
  });

  it("leases a member's computer to their chat's run, which another member's run never holds up", async () => {
    const bobs = (await memberComputer(bob))!;
    const chatOf = (userId: string) =>
      system.thread.findUniqueOrThrow({
        where: { memberBotId_memberUserId: { memberBotId: botId, memberUserId: userId } },
      });
    const [bobChat, carolChat] = await Promise.all([chatOf(bob), chatOf(carol)]);
    const task = await system.task.create({
      data: { spaceId, botId, threadId: bobChat.id, userId: bob, prompt: "", status: "queued" },
    });
    const leaseExpiresAt = new Date(Date.now() + 60_000);
    const running = (threadId: string, userId: string, trigger: string) =>
      system.run.create({
        data: {
          spaceId,
          botId,
          threadId,
          taskId: task.id,
          userId,
          status: "running",
          trigger,
          leaseOwner: "worker",
          leaseFence: 1,
          leaseExpiresAt,
        },
      });
    const bobsRoutine = await running(bobChat.id, bob, "routine");
    // Carol's chat run is waiting for a computer, but her own, not Bob's.
    const carolsChat = await running(carolChat.id, carol, "chat");
    await system.run.update({
      where: { id: carolsChat.id },
      data: { computerUseStartedAt: new Date() },
    });
    const lease = await waitForRunComputerLease(
      system,
      { computerId: bobs.id, botId, runId: bobsRoutine.id, workerId: "worker", runFence: 1 },
      AbortSignal.timeout(10_000),
    );
    expect(lease).toMatchObject({ computerId: bobs.id, runId: bobsRoutine.id });
    await system.computerExecutionLease.deleteMany({ where: { computerId: bobs.id } });
    await system.run.deleteMany({ where: { id: { in: [bobsRoutine.id, carolsChat.id] } } });
    await system.task.delete({ where: { id: task.id } });
  });

  const backupJob = async (computerId: string) => {
    const [job] = await system.$queryRaw<Array<{ run_at: Date; payload: unknown }>>`
      SELECT run_at, payload FROM graphile_worker._private_jobs
      WHERE key = ${memberComputerCleanupJobKey(computerId)}`;
    return job;
  };
  const remove = (userId: string) =>
    runAsTenant(actor(alice), () =>
      removeSpaceMember(
        // The backup job is written for real, so it commits only with the departure.
        { prisma: db, jobs: new GraphileJobPublisher(app.pool) },
        { spaceId, userId: alice, memberUserId: userId },
      ),
    );

  it("deletes a member's computer when they leave, never handing it to the owner", async () => {
    const carols = (await memberComputer(carol))!;
    expect(carols).not.toBeNull();
    const departure = await remove(carol);
    expect(departure.memberComputers).toEqual([{ id: carols.id, spaceId, userId: carol }]);
    // The departure recorded a backup job for it, due after the cleanup that follows.
    const backup = await backupJob(carols.id);
    expect(backup?.run_at.getTime()).toBeGreaterThan(Date.now() + 5 * 60_000);
    expect(JSON.stringify(backup?.payload)).toContain(carols.id);
    // Retired with the departure: still Carol's, but no chat of hers finds it again.
    expect(await memberComputer(carol)).toBeNull();
    expect(
      await system.computer.findUnique({ where: { id: carols.id }, select: { userId: true } }),
    ).toEqual({ userId: carol });
    jobs.cancel.mockClear();
    await runAsTenant(actor(alice), () =>
      afterSpaceDeparture(deps(), { spaceId, userId: alice }, departure, carol),
    );
    expect(await system.computer.findUnique({ where: { id: carols.id } })).toBeNull();
    expect(jobs.cancel).toHaveBeenCalledWith(memberComputerCleanupJobKey(carols.id));
    expect(await memberComputer(bob)).not.toBeNull();
    await system.$executeRaw`SELECT graphile_worker.remove_job(${memberComputerCleanupJobKey(carols.id)})`;
  });

  it("deletes a departed member's computer from the backup job when the cleanup after it fails", async () => {
    await as(dave).computer.boot({ botId });
    const daves = (await memberComputer(dave))!;
    expect(daves.providerRef).toBeTruthy();
    const usage = await system.computerRun.findFirstOrThrow({
      where: { computerId: daves.id, endedAt: null },
    });
    const departure = await remove(dave);
    expect(await backupJob(daves.id)).toBeDefined();
    const destroy = vi.spyOn(sandbox, "destroy").mockRejectedValueOnce(new Error("provider down"));
    jobs.enqueue.mockClear();
    jobs.cancel.mockClear();
    await runAsTenant(actor(alice), () =>
      afterSpaceDeparture(deps(), { spaceId, userId: alice }, departure, dave),
    );
    // Nobody reaches it, and it waits for the job, now due, instead of being forgotten.
    expect(await system.computer.findUnique({ where: { id: daves.id } })).toMatchObject({
      scopeKey: `retired:${daves.id}`,
      memberBotId: null,
    });
    expect(jobs.cancel).not.toHaveBeenCalled();
    expect(await system.computerRun.findUnique({ where: { id: usage.id } })).toMatchObject({
      endedAt: null,
      endReason: null,
    });
    expect(jobs.enqueue).toHaveBeenCalledWith(
      memberComputerCleanupJob({ spaceId, userId: dave, computerId: daves.id }),
    );
    // Dave rejoins before the job runs and gets a fresh computer, which the job leaves alone.
    await system.spaceMember.create({
      data: {
        id: `${dave}-rejoined`,
        spaceId,
        organizationId,
        userId: dave,
        createdAt: new Date(),
      },
    });
    await as(dave).computer.boot({ botId });
    const rejoined = (await memberComputer(dave))!;
    expect(rejoined.id).not.toBe(daves.id);
    const handlers = createBackgroundJobHandlers({
      prisma: db,
      sandbox,
      home: new LocalAgentHomeStore(dataDir),
      dataDir,
      jobs,
    } as unknown as Parameters<typeof createBackgroundJobHandlers>[0]);
    await handlers["computer.member-cleanup"]({ spaceId, userId: dave, computerId: daves.id });
    expect(await system.computer.findUnique({ where: { id: daves.id } })).toBeNull();
    expect(await system.computerRun.findUnique({ where: { id: usage.id } })).toMatchObject({
      endedAt: expect.any(Date),
      endReason: "deleted",
    });
    expect(await system.computer.findUnique({ where: { id: rejoined.id } })).not.toBeNull();
    expect(destroy).toHaveBeenLastCalledWith(
      expect.objectContaining({ providerRef: daves.providerRef }),
      expect.anything(),
      { requireRemoval: true },
    );
    destroy.mockRestore();
    await system.$executeRaw`SELECT graphile_worker.remove_job(${memberComputerCleanupJobKey(daves.id)})`;
  });

  it("deletes every member's computer when the bot goes back to one shared chat", async () => {
    const bobs = (await memberComputer(bob))!;
    const lesson = await system.taughtSkill.create({
      data: { spaceId, botId, userId: bob, memberUserId: bob, goal: "Mine", status: "saved" },
    });
    expect((await as(bob).skills.list({ botId })).map((skill) => skill.id)).toEqual([lesson.id]);
    // A lesson on a member's own computer, which the owner cannot see, holds off the switch.
    const live = await system.taughtSkill.create({
      data: { spaceId, botId, userId: bob, memberUserId: bob, goal: "Live", status: "recording" },
    });
    await expect(as(alice).bots.update({ botId, conversationMode: "shared" })).rejects.toThrow(
      "Stop teaching",
    );
    await system.taughtSkill.delete({ where: { id: live.id } });
    // A takeover Bob left waiting in his own chat stays off the bot's computer once it is shared.
    const bobChat = await system.thread.findUniqueOrThrow({
      where: { memberBotId_memberUserId: { memberBotId: botId, memberUserId: bob } },
    });
    const task = await system.task.create({
      data: { spaceId, botId, threadId: bobChat.id, userId: bob, prompt: "", status: "queued" },
    });
    const waiting = await system.run.create({
      data: {
        spaceId,
        botId,
        threadId: bobChat.id,
        taskId: task.id,
        userId: bob,
        status: "waiting_takeover",
        trigger: "chat",
      },
    });
    const destroy = vi.spyOn(sandbox, "destroy");
    await as(alice).bots.update({ botId, conversationMode: "shared" });
    const linked = await system.computer.findUniqueOrThrow({ where: { id: botComputerId } });
    expect(await system.run.count({ where: runsOnComputer(linked) })).toBe(0);
    expect((await as(bob).computer.status({ botId })).takeoverRequested).toBeFalsy();
    await system.run.delete({ where: { id: waiting.id } });
    // Its private skills wait unseen, even by their teacher, rather than reach the shared chat.
    expect(await as(bob).skills.list({ botId })).toEqual([]);
    // A lesson Bob drafted before the switch still reports only to his own chat.
    const drafted = await system.taughtSkill.create({
      data: { spaceId, botId, userId: bob, memberUserId: bob, goal: "Drafted", status: "draft" },
    });
    const handlers = createBackgroundJobHandlers({
      ...deps(),
    } as unknown as Parameters<typeof createBackgroundJobHandlers>[0]);
    await handlers["skill.teaching-expire"]({ skillId: drafted.id });
    const cards = async (threadId: string) =>
      (await system.message.findMany({ where: { threadId }, select: { blocks: true } })).filter(
        (message) => JSON.stringify(message.blocks).includes(drafted.id),
      ).length;
    const sharedChat = await system.thread.findUniqueOrThrow({ where: { botId } });
    expect(await cards(bobChat.id)).toBe(1);
    expect(await cards(sharedChat.id)).toBe(0);
    await system.taughtSkill.delete({ where: { id: drafted.id } });
    await expect(as(bob).skills.testRun({ skillId: lesson.id })).rejects.toThrow();
    await system.taughtSkill.delete({ where: { id: lesson.id } });
    expect(await system.computer.count({ where: { scope: "member", memberBotId: botId } })).toBe(0);
    expect(destroy).toHaveBeenCalledWith(
      expect.objectContaining({ providerRef: bobs.providerRef }),
      expect.anything(),
      { requireRemoval: true },
    );
    // Shared again, every member's status is the bot's own computer.
    expect((await as(bob).computer.status({ botId })).computerId).toBe(botComputerId);
  });

  it("deletes members' computers with the bot", async () => {
    await as(alice).bots.update({ botId, conversationMode: "private" });
    await as(bob).computer.boot({ botId });
    expect(await memberComputer(bob)).not.toBeNull();
    // Archiving ends a lesson Bob is teaching on his own computer, hidden from the archiver.
    const lesson = await as(bob).skills.start({ botId, goal: "File my expenses" });
    await as(alice).bots.archive({ botId });
    expect(await system.taughtSkill.findUniqueOrThrow({ where: { id: lesson.id } })).toMatchObject({
      status: "draft",
    });
    await as(alice).bots.restore({ botId });
    await as(alice).bots.remove({ botId, deleteMemories: true });
    expect(await system.computer.count({ where: { scope: "member", spaceId } })).toBe(0);
  });
});
