import { randomUUID } from "node:crypto";
import { APP_USAGE_TODAY, PHONE_APP_USAGE_TOOL } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  answerRunInput,
  asSystem,
  createDb,
  createOrganizationWithDefaultSpace,
  ensureMemberThread,
  phoneApprovalTarget,
  runAsTenant,
  sendUserMessage,
} from "@rakazo/db";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApprovalAskBlock } from "../../approvals/approval-ask.js";
import { hashUserDeviceToken } from "../../computers/host/user-device-gateway.js";
import {
  canReadPairedDeviceDirectory,
  readPairedDeviceDirectory,
} from "./paired-device-directory.js";
import { pairedPhone, reportPhoneCapability } from "./paired-phones.js";

const url = process.env.VERIFY_DATABASE === "1" && process.env.DATABASE_URL;

describe.skipIf(!url)("paired device directory", () => {
  const userId = randomUUID();
  const peer = randomUUID();
  const spaceId = randomUUID();
  const lease = { owner: "fixture-worker", fence: 2 };
  const now = Date.parse("2026-01-01T00:00:00.000Z");
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;

  beforeAll(async () => {
    // A non-UTC session exposes shifts in the desktop's last seen time and the phone's observation.
    const connection = new URL(url as string);
    connection.searchParams.set("options", "-c TimeZone=Asia/Kolkata");
    db = createDb(connection.href);
    system = asSystem(db.prisma);
    await system.user.createMany({
      data: [userId, peer].map((id) => ({ id, name: "Test", email: `${id}@example.test` })),
    });
  });
  beforeEach(async () => {
    await createOrganizationWithDefaultSpace(system, {
      userId,
      orgId: spaceId,
      name: "Test",
      slug: spaceId,
    });
  });
  afterEach(async () => {
    await system.organization.deleteMany({ where: { id: spaceId } });
    await system.userDevice.deleteMany({ where: { userId: { in: [userId, peer] } } });
  });
  afterAll(async () => {
    try {
      await system.user.deleteMany({ where: { id: { in: [userId, peer] } } });
    } finally {
      await db.prisma.$disconnect();
      await db.pool.end();
    }
  });

  async function addPeer() {
    // The organization membership trigger also enrolls them in the default Space.
    const member = { userId: peer, organizationId: spaceId, createdAt: new Date() };
    await system.member.create({ data: { ...member, id: randomUUID(), role: "member" } });
  }

  async function start(privateChat = false) {
    const botId = randomUUID();
    await system.bot.create({
      data: {
        id: botId,
        spaceId,
        userId,
        name: "Assistant",
        color: "blue",
        conversationMode: privateChat ? "private" : "shared",
      },
    });
    const threadId = privateChat
      ? await ensureMemberThread(system, { userId, spaceId, botId })
      : (await system.thread.create({ data: { userId, spaceId, botId } })).id;
    const owner = { userId, spaceId, threadId, botId };
    const sent = await runAsTenant(owner, () =>
      sendUserMessage(db.prisma, {
        ...owner,
        authorUserId: userId,
        trigger: "user",
        blocks: [{ kind: "text", text: "My devices" }],
        prompt: "My devices",
      }),
    );
    if (!sent.runId) throw new Error("Expected a direct run");
    const run = await system.run.update({
      where: { id: sent.runId },
      data: {
        status: "running",
        leaseOwner: lease.owner,
        leaseFence: lease.fence,
        leaseExpiresAt: new Date(Date.now() + 60_000),
      },
    });
    const read = () =>
      runAsTenant(owner, () => readPairedDeviceDirectory(db.prisma, run, lease, now));
    return { run, read };
  }

  it("lists all live pairings in id order without treating a grant as a capability", async () => {
    const { read } = await start();
    const base = { userId, name: "Laptop", platform: "win32" };
    const phone = {
      ...base,
      name: "Same phone",
      platform: "android",
      kind: "mobile",
      sessionId: randomUUID(),
    };
    const id = (suffix: string) => `${spaceId}-${suffix}`;
    const stale = new Date(now - 75_000);
    const fresh = new Date(now - 74_999);
    await system.userDevice.createMany({
      data: [
        { ...phone, id: id("e") },
        { ...phone, id: id("d"), alias: "工作手机" },
        { ...base, id: id("c"), name: "Desk\n\u202EPC" },
        { ...base, id: id("b"), lastSeenAt: stale },
        { ...base, id: id("a"), lastSeenAt: fresh },
        { ...base, id: id("revoked"), revokedAt: new Date() },
        { ...phone, id: id("foreign"), userId: peer },
      ].map((row) => ({ ...row, tokenHash: randomUUID() })),
    });
    await system.deviceGrant.create({ data: { deviceId: id("e"), action: APP_USAGE_TODAY } });
    await system.userDeviceConnection.createMany({
      data: [fresh, stale].map((heartbeatAt, i) => ({
        deviceId: id(i ? "b" : "a"),
        connectionId: randomUUID(),
        address: "http://example.test",
        heartbeatAt,
      })),
    });
    const facts = { references: { aliases: [], roles: [] }, capabilities: [] };
    const computer = { ...facts, kind: "computer", platform: "win32", name: "Laptop" };
    const mobile = {
      ...facts,
      kind: "phone",
      platform: "android",
      name: "Same phone",
      connection: { status: "unknown", lastSeenAt: null },
    };
    expect(await read()).toEqual({
      devices: [
        {
          ...computer,
          deviceId: id("a"),
          connection: { status: "online", lastSeenAt: fresh.toISOString() },
        },
        {
          ...computer,
          deviceId: id("b"),
          connection: { status: "offline", lastSeenAt: stale.toISOString() },
        },
        {
          ...computer,
          deviceId: id("c"),
          name: "Desk PC",
          connection: { status: "offline", lastSeenAt: null },
        },
        { ...mobile, deviceId: id("d"), references: { aliases: ["工作手机"], roles: [] } },
        { ...mobile, deviceId: id("e") },
      ],
    });
  });

  async function signInPhone() {
    const deviceToken = randomUUID();
    const sessionId = randomUUID();
    await system.session.create({
      data: {
        id: sessionId,
        userId,
        token: randomUUID(),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const device = await system.userDevice.create({
      data: {
        userId,
        sessionId,
        kind: "mobile",
        platform: "android",
        name: "Phone",
        tokenHash: hashUserDeviceToken(deviceToken),
      },
    });
    const phone = await pairedPhone(db.prisma, deviceToken, { userId, sessionId });
    expect(phone?.id).toBe(device.id);
    return { phone, deviceToken, device, sessionId };
  }

  async function waitingPhoneApproval(alias?: string) {
    const { run } = await start();
    const { device } = await signInPhone();
    if (alias) await system.userDevice.update({ where: { id: device.id }, data: { alias } });
    const grant = { deviceId: device.id, action: APP_USAGE_TODAY };
    await system.deviceGrant.create({ data: grant });
    const scope = { spaceId, userId, threadId: run.threadId, runId: run.id };
    const request = { phone: device.id, app: "Reader" };
    const effect = await system.externalEffect.create({
      data: {
        runId: run.id,
        spaceId,
        kind: PHONE_APP_USAGE_TOOL,
        status: "intended",
        request,
        idempotencyKey: randomUUID(),
      },
    });
    const target = await runAsTenant(scope, () =>
      phoneApprovalTarget(db.prisma, scope, effect, "issue"),
    );
    if (!target) throw new Error("Expected an identifiable phone");
    const block = buildApprovalAskBlock(effect.id, effect.kind, request, [], {
      phoneReview: target.revision,
    });
    const message = await system.message.create({
      data: {
        threadId: run.threadId,
        runId: run.id,
        botId: run.botId,
        role: "bot",
        seq: 2,
        blocks: [block],
      },
    });
    await system.run.update({ where: { id: run.id }, data: { status: "waiting_input" } });
    const display = () =>
      runAsTenant(scope, () => phoneApprovalTarget(db.prisma, scope, effect, "display"));
    const answer = (decision: string, phoneReview?: string) =>
      runAsTenant(scope, () =>
        answerRunInput(db.prisma, {
          ...scope,
          answeredByUserId: userId,
          messageId: message.id,
          approvalEffectId: effect.id,
          answer: decision,
          phoneReview,
        }),
      );
    return { answer, target, display, grant, effect };
  }

  it("approves only the phone revision seen by the owner", async () => {
    const { answer, display, target, effect } = await waitingPhoneApproval("Work");
    expect((await display())?.label).toBe("Work (Phone)");
    await expect(answer("allow")).rejects.toMatchObject({ kind: "CONFLICT" });
    expect(await answer("allow", target.revision)).toBe(true);
    expect(await system.externalEffect.findUnique({ where: { id: effect.id } })).toMatchObject({
      status: "approved",
      request: effect.request,
    });
  });

  it.each([
    [
      "a second ungranted phone becomes indistinguishable",
      async () => {
        await signInPhone();
      },
    ],
    ["someone joins the shared chat", addPeer],
    [
      "the phone is renamed",
      async (grant: { deviceId: string }) => {
        await system.userDevice.update({ where: { id: grant.deviceId }, data: { alias: "Work" } });
      },
    ],
    [
      "access is revoked and granted again",
      async (grant: { deviceId: string; action: string }) => {
        await system.deviceGrant.deleteMany({ where: grant });
        await system.deviceGrant.create({ data: grant });
      },
    ],
  ] as const)("blocks a stale Always allow when %s", async (_, change) => {
    const { answer, target, grant, effect } = await waitingPhoneApproval();
    await change(grant);
    await expect(answer("always", target.revision)).rejects.toMatchObject({ kind: "CONFLICT" });
    expect(await answer("deny")).toBe(true);
    expect(await system.externalEffect.findUnique({ where: { id: effect.id } })).toMatchObject({
      status: "denied",
    });
  });

  it("stops attributing the source when the same paired phone moves to a replacement login", async () => {
    const { run } = await start(true);
    const { device, sessionId } = await signInPhone();
    const first = { ...lease, fence: 1 };
    await system.run.update({ where: { id: run.id }, data: { leaseFence: first.fence } });
    await system.$executeRaw`UPDATE messages SET "sourceDeviceId" = ${device.id},
      "sourceDeviceSessionId" = ${sessionId} WHERE id = ${run.sourceMessageId}`;
    const access = () =>
      runAsTenant({ userId, spaceId }, () => canReadPairedDeviceDirectory(db.prisma, run, first));
    expect(await access()).toEqual({ sourceDeviceId: device.id });
    const replacement = await signInPhone();
    await system.userDevice.update({
      where: { id: device.id },
      data: { sessionId: replacement.sessionId },
    });
    expect(await access()).toBe(true);
  });

  it("shows the latest reported support without assuming the phone is online", async () => {
    const { read } = await start(true);
    const { phone, deviceToken, device } = await signInPhone();
    const timestamp = Date.now() - 5000; // This phone's clock is slightly behind the server.
    const supported = {
      actionId: APP_USAGE_TODAY,
      actionVersion: 1,
      support: "supported",
      observedAt: new Date(timestamp).toISOString(),
    } as const;
    const unknown = {
      ...supported,
      support: "unknown",
      observedAt: new Date(timestamp + 1).toISOString(),
    } as const;
    const report = (
      capability: typeof supported | typeof unknown,
      previousObservedAt: string | null,
    ) => reportPhoneCapability(db.prisma, phone, { deviceToken, capability, previousObservedAt });
    await report(supported, null);
    expect((await read())?.devices).toMatchObject([
      {
        deviceId: device.id,
        capabilities: [supported],
        connection: { status: "unknown", lastSeenAt: null },
      },
    ]);
    await report(unknown, supported.observedAt);
    expect((await read())?.devices[0]?.capabilities).toEqual([{ ...unknown, actionVersion: null }]);
  });

  it("distinguishes an empty directory from a chat that gained another reader", async () => {
    const { run, read } = await start();
    const canReplay = () =>
      runAsTenant({ userId, spaceId }, () => canReadPairedDeviceDirectory(db.prisma, run, lease));
    expect(await read()).toEqual({ devices: [] });
    expect(await canReplay()).toBe(true);
    await addPeer();
    expect(await read()).toBeNull();
    expect(await canReplay()).toBe(false);
  });

  it("rechecks membership even for the owner's private member thread", async () => {
    await addPeer();
    const { read } = await start(true);
    expect(await read()).toEqual({ devices: [] });
    await system.spaceMember.delete({ where: { spaceId_userId: { spaceId, userId } } });
    expect(await read()).toBeNull();
  });

  it("does not let a peer in the same Space use the owner's run and lease", async () => {
    await addPeer();
    const { run } = await start(true);
    const read = () => readPairedDeviceDirectory(db.prisma, run, lease, now);
    expect(await runAsTenant({ spaceId, userId: peer }, read)).toBeNull();
  });

  it("refuses the previous worker after a lease takeover and the current worker after expiry", async () => {
    const { run, read } = await start();
    const where = { id: run.id };
    await system.run.update({ where, data: { leaseFence: { increment: 1 } } });
    expect(await read()).toBeNull();
    await system.run.update({
      where,
      data: { leaseFence: lease.fence, leaseExpiresAt: new Date(0) },
    });
    expect(await read()).toBeNull();
  });

  it("loses access if the bot is handed to another account", async () => {
    const { run, read } = await start();
    await system.bot.update({ where: { id: run.botId }, data: { userId: peer } });
    expect(await read()).toBeNull();
  });

  it("does not inherit the owner's permission after a routine joins the run", async () => {
    const { run, read } = await start();
    await system.steeringMessage.create({
      data: {
        botId: run.botId,
        userId,
        runId: run.id,
        messageId: run.sourceMessageId!,
        originTrigger: "routine",
        claimedAt: new Date(),
      },
    });
    expect(await read()).toBeNull();
  });
});
