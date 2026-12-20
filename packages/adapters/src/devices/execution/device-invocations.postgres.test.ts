import { randomUUID } from "node:crypto";
import { APP_USAGE_TODAY } from "@rakazo/contracts";
import {
  asSystem,
  createDb,
  createThreadEvents,
  LocalKeyProvider,
  provisionMessagingIdentity,
  runAsTenant,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { hashUserDeviceToken } from "../../computers/host/user-device-gateway.js";
import { InMemoryRealtimeFanout } from "../../notifications/realtime.js";
import type { PairedPhone } from "../registry/paired-phones.js";
import { pairedPhone, reportPhoneCapability, setPhoneGrant } from "../registry/paired-phones.js";
import {
  claimDeviceWork,
  expireDeviceInvocation,
  invokeDevice,
  submitDeviceResult,
} from "./device-invocations.js";
import { NO_ANSWER, NOT_STARTED, PHONE_UNAVAILABLE } from "./device-results.prompt.js";

const url = process.env.VERIFY_DATABASE === "1" && process.env.DATABASE_URL;

const USAGE = {
  status: "ok",
  from: "2026-12-02T00:00:00+01:00",
  to: "2026-12-02T15:00:00+01:00",
  timeZone: "Europe/Paris",
  apps: [{ name: "Chat", packageName: "com.example.chat", foregroundMs: 1_800_000 }],
} as const;

describe.skipIf(!url)("paired phone invocations", () => {
  const lease = { owner: "test-worker", fence: 1 };
  let db: ReturnType<typeof createDb>;
  let system: ReturnType<typeof asSystem<typeof db.prisma>>;
  let identity: { userId: string; spaceId: string; botId: string; threadId: string };
  let sessionId: string;
  const jobs = { enqueueIn: vi.fn(async () => undefined), cancelIn: vi.fn(async () => undefined) };
  let deps: {
    prisma: typeof db.prisma;
    jobs: typeof jobs;
    events: ReturnType<typeof createThreadEvents>;
  };

  function openDb(connectionString: string) {
    return createDb(connectionString, {
      keyProvider: new LocalKeyProvider([{ id: "test-key", key: Buffer.alloc(32, 1) }]),
      encryptContent: true,
    });
  }

  beforeAll(async () => {
    db = openDb(url as string);
    system = asSystem(db.prisma);
    deps = {
      prisma: db.prisma,
      jobs,
      events: createThreadEvents(db.prisma, new InMemoryRealtimeFanout()),
    };
    const { userId, spaceId, botId, threadId } = await provisionMessagingIdentity(system, {
      provider: "email",
      address: `phone-${randomUUID()}@example.test`,
    });
    identity = { userId, spaceId, botId, threadId };
    sessionId = await newSession();
  });

  async function newSession() {
    const id = randomUUID();
    await system.session.create({
      data: {
        id,
        userId: identity.userId,
        token: randomUUID(),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    return id;
  }

  afterAll(async () => {
    if (identity) await system.user.delete({ where: { id: identity.userId } });
    if (db) await db.pool.end();
  });

  async function phone(
    granted = true,
    login = sessionId,
  ): Promise<PairedPhone & { token: string }> {
    const token = randomUUID();
    const device = await system.userDevice.create({
      data: {
        userId: identity.userId,
        name: "Test phone",
        platform: "android",
        kind: "mobile",
        tokenHash: hashUserDeviceToken(token),
        sessionId: login,
        ...(granted ? { grants: { create: { action: APP_USAGE_TODAY } } } : {}),
      },
    });
    return {
      id: device.id,
      userId: device.userId,
      platform: device.platform,
      sessionId: login,
      token,
    };
  }

  async function runWithEffect() {
    const task = await system.task.create({
      data: { ...identity, prompt: "Phone fixture", status: "running" },
    });
    const run = await system.run.create({
      data: {
        ...identity,
        taskId: task.id,
        trigger: "user",
        status: "running",
        leaseOwner: lease.owner,
        leaseFence: lease.fence,
        leaseExpiresAt: new Date(Date.now() + 10 * 60_000),
      },
    });
    const effect = await system.externalEffect.create({
      data: {
        spaceId: identity.spaceId,
        runId: run.id,
        kind: "phone_app_usage",
        idempotencyKey: randomUUID(),
        status: "executing",
        request: {},
      },
    });
    return { run, effectId: effect.id };
  }

  function invoke(deviceId: string, parent = new AbortController().signal) {
    return runWithEffect().then(({ run, effectId }) => ({
      effectId,
      answer: runAsTenant(identity, () =>
        invokeDevice(
          deps,
          run,
          lease,
          effectId,
          { deviceId, action: APP_USAGE_TODAY, input: { app: "Chat" } },
          parent,
        ),
      ),
    }));
  }

  const invocation = (effectId: string) =>
    vi.waitFor(async () => {
      const row = await system.deviceInvocation.findUnique({ where: { effectId } });
      if (!row) throw new Error("not recorded yet");
      return row;
    });

  const expire = (id: string) =>
    runAsTenant(identity, () => expireDeviceInvocation(deps, id, { cancelBackup: false }));

  const effect = (id: string) => system.externalEffect.findUniqueOrThrow({ where: { id } });

  async function withPhoneDbIn(
    timeZone: string,
    work: (prisma: typeof db.prisma) => Promise<void>,
  ) {
    const connection = new URL(url as string);
    const options = connection.searchParams.get("options");
    connection.searchParams.set(
      "options",
      [options, `-c TimeZone=${timeZone}`].filter(Boolean).join(" "),
    );
    const { prisma, pool } = openDb(connection.href);
    try {
      await work(prisma);
    } finally {
      await prisma.$disconnect();
      await pool.end();
    }
  }

  it("hands claimed work to its phone and settles the run with the phone's answer", async () => {
    const mine = await phone();
    const { effectId, answer } = await invoke(mine.id);
    const recorded = await invocation(effectId);
    expect(jobs.enqueueIn).toHaveBeenCalled();

    // A session east of UTC skips fresh work if it reads the UTC deadline as local time.
    await withPhoneDbIn("Asia/Kolkata", async (prisma) => {
      const work = await claimDeviceWork(prisma, mine);
      expect(work).toEqual([
        expect.objectContaining({
          invocationId: recorded.id,
          action: APP_USAGE_TODAY,
          actionVersion: 1,
          input: { app: "Chat" },
        }),
      ]);
      expect(await claimDeviceWork(prisma, mine)).toEqual([]);
      expect(await submitDeviceResult({ ...deps, prisma }, mine, recorded.id, USAGE)).toBe(true);
    });

    expect(await answer).toEqual(USAGE);
    expect(await effect(effectId)).toMatchObject({ status: "completed", result: USAGE });
    expect(
      await system.deviceInvocation.findUniqueOrThrow({ where: { id: recorded.id } }),
    ).toMatchObject({ phase: "succeeded", result: USAGE });
    expect(jobs.cancelIn).toHaveBeenCalled();
  });

  async function queueUsage(deviceId: string) {
    const { run, effectId } = await runWithEffect();
    return system.deviceInvocation.create({
      data: {
        effectId,
        runId: run.id,
        userId: run.userId,
        spaceId: run.spaceId,
        deviceId,
        action: APP_USAGE_TODAY,
        actionVersion: 1,
        input: {},
        phase: "queued",
        deadline: new Date(Date.now() + 90_000),
      },
    });
  }

  it("ignores a repeated or malformed answer", async () => {
    const mine = await phone();
    const { effectId, answer } = await invoke(mine.id);
    const recorded = await invocation(effectId);
    await claimDeviceWork(db.prisma, mine);
    expect(await submitDeviceResult(deps, mine, recorded.id, { status: "ok" })).toBe(false);
    expect(await submitDeviceResult(deps, mine, recorded.id, USAGE)).toBe(true);
    expect(
      await submitDeviceResult(deps, mine, recorded.id, { status: "permission_required" }),
    ).toBe(false);
    expect(await answer).toEqual(USAGE);
  });

  it("keeps work away from another phone of the same user", async () => {
    const mine = await phone();
    const other = await phone();
    const { effectId, answer } = await invoke(mine.id);
    const recorded = await invocation(effectId);
    expect(await claimDeviceWork(db.prisma, other)).toEqual([]);
    await claimDeviceWork(db.prisma, mine);
    expect(await submitDeviceResult(deps, other, recorded.id, USAGE)).toBe(false);
    expect(await submitDeviceResult(deps, mine, recorded.id, USAGE)).toBe(true);
    await answer;
  });

  it("sends nothing to a phone that is revoked or no longer granted", async () => {
    const revoked = await phone();
    await system.userDevice.update({ where: { id: revoked.id }, data: { revokedAt: new Date() } });
    const ungranted = await phone(false);
    for (const target of [revoked, ungranted]) {
      const { effectId, answer } = await invoke(target.id);
      expect(await answer).toEqual(PHONE_UNAVAILABLE);
      expect(await effect(effectId)).toMatchObject({ status: "completed" });
      expect(await system.deviceInvocation.findUnique({ where: { effectId } })).toBeNull();
    }
    expect(
      await pairedPhone(db.prisma, revoked.token, { userId: identity.userId, sessionId }),
    ).toBeNull();

    const later = await phone();
    const { effectId } = await invoke(later.id);
    const recorded = await invocation(effectId);
    await system.deviceGrant.deleteMany({ where: { deviceId: later.id } });
    expect(await claimDeviceWork(db.prisma, later)).toEqual([]);
    expect(await submitDeviceResult(deps, later, recorded.id, USAGE)).toBe(false);
    await expire(recorded.id);
  });

  it("refuses an answer that arrives after the deadline", async () => {
    const mine = await phone();
    const { effectId } = await invoke(mine.id);
    const recorded = await invocation(effectId);
    await claimDeviceWork(db.prisma, mine);
    await system.deviceInvocation.update({
      where: { id: recorded.id },
      data: { deadline: new Date(Date.now() - 1_000) },
    });
    await withPhoneDbIn("America/New_York", async (prisma) => {
      expect(await submitDeviceResult({ ...deps, prisma }, mine, recorded.id, USAGE)).toBe(false);
    });
    expect(await expire(recorded.id)).toEqual(NO_ANSWER);
  });

  it("refuses a phone revoked after it authenticated", async () => {
    const mine = await phone();
    const { effectId } = await invoke(mine.id);
    const recorded = await invocation(effectId);
    await system.userDevice.update({ where: { id: mine.id }, data: { revokedAt: new Date() } });
    expect(await claimDeviceWork(db.prisma, mine)).toEqual([]);
    expect(await setPhoneGrant(db.prisma, mine, APP_USAGE_TODAY, true)).toEqual({
      paired: false,
      grants: [],
    });
    await expire(recorded.id);
  });

  it("names the phone only under the sign-in that paired it", async () => {
    const mine = await phone();
    const session = { userId: identity.userId, sessionId };
    expect(await pairedPhone(db.prisma, mine.token, session)).toMatchObject({ id: mine.id });
    expect(
      await pairedPhone(db.prisma, mine.token, { ...session, sessionId: randomUUID() }),
    ).toBeNull();
  });

  it("only replaces the observation read before probing this phone", async () => {
    const mine = await phone(false);
    const timestamp = Date.now() - 5000;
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
    ) =>
      reportPhoneCapability(db.prisma, mine, {
        deviceToken: mine.token,
        capability,
        previousObservedAt,
      });
    const snapshot = () => system.userDevice.findUniqueOrThrow({ where: { id: mine.id } });
    const results = await Promise.all([report(supported, null), report(supported, null)]);
    expect(results.sort()).toEqual([false, true]);
    expect(await snapshot()).toMatchObject({
      appUsageVersion: 1,
      appUsageObservedAt: new Date(supported.observedAt),
    });
    expect(await report(unknown, null)).toBe(false);
    expect(await report(unknown, supported.observedAt)).toBe(true);
    expect(await report(supported, unknown.observedAt)).toBe(false);
    expect(await snapshot()).toMatchObject({
      appUsageVersion: null,
      appUsageObservedAt: new Date(unknown.observedAt),
    });
    expect(await system.deviceGrant.count({ where: { deviceId: mine.id } })).toBe(0);
  });

  it("fences a report when the sign-in ends after device authentication", async () => {
    const mine = await phone(false, await newSession());
    const paired = await pairedPhone(db.prisma, mine.token, mine);
    expect(paired?.id).toBe(mine.id);
    await system.session.delete({ where: { id: mine.sessionId } });
    expect(
      await reportPhoneCapability(db.prisma, paired, {
        deviceToken: mine.token,
        previousObservedAt: null,
        capability: {
          actionId: APP_USAGE_TODAY,
          actionVersion: 1,
          support: "supported",
          observedAt: new Date().toISOString(),
        },
      }),
    ).toBe(false);
    expect(await system.userDevice.findUniqueOrThrow({ where: { id: mine.id } })).toMatchObject({
      appUsageObservedAt: null,
      appUsageVersion: null,
    });
  });

  it("settles unanswered work without sending it again", async () => {
    const mine = await phone();
    const waiting = new AbortController();
    const unclaimed = await invoke(mine.id, waiting.signal);
    const claimed = await invoke(mine.id, waiting.signal);
    const unclaimedRow = await invocation(unclaimed.effectId);
    const claimedRow = await invocation(claimed.effectId);
    await system.deviceInvocation.update({
      where: { id: unclaimedRow.id },
      data: { deadline: new Date(Date.now() - 1) },
    });
    expect((await claimDeviceWork(db.prisma, mine)).map((work) => work.invocationId)).toEqual([
      claimedRow.id,
    ]);
    waiting.abort();
    await Promise.allSettled([unclaimed.answer, claimed.answer]);

    expect(await expire(unclaimedRow.id)).toEqual(NOT_STARTED);
    expect(await expire(claimedRow.id)).toEqual(NO_ANSWER);
    expect(await effect(unclaimed.effectId)).toMatchObject({ result: NOT_STARTED });
    expect(await effect(claimed.effectId)).toMatchObject({ result: NO_ANSWER });
    const phases = await system.deviceInvocation.findMany({
      where: { id: { in: [unclaimedRow.id, claimedRow.id] } },
      select: { id: true, phase: true },
    });
    expect(Object.fromEntries(phases.map((row) => [row.id, row.phase]))).toEqual({
      [unclaimedRow.id]: "expired",
      [claimedRow.id]: "uncertain",
    });
    expect(await submitDeviceResult(deps, mine, claimedRow.id, USAGE)).toBe(false);
    expect(await claimDeviceWork(db.prisma, mine)).toEqual([]);
  });

  it("keeps the newest usage check when a batch answers concurrently and an older reply arrives last", async () => {
    const mine = await phone();
    const older = await queueUsage(mine.id);
    const allowed = await queueUsage(mine.id);
    const denied = await queueUsage(mine.id);
    await claimDeviceWork(db.prisma, mine);
    const { updatedAt } = await system.deviceInvocation.findUniqueOrThrow({
      where: { id: older.id },
    });
    const checked = (offset: number) => new Date(updatedAt.getTime() + offset).toISOString();
    const latest = checked(2);
    await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(Date.parse(latest)));
    const ok = { ...USAGE, apps: [], to: latest };
    const results = await Promise.all([
      submitDeviceResult(deps, mine, allowed.id, ok, { allowed: true, observedAt: checked(1) }),
      submitDeviceResult(
        deps,
        mine,
        denied.id,
        { status: "permission_required" },
        { allowed: false, observedAt: latest },
      ),
    ]);
    expect(results).toEqual([true, true]);
    expect(
      await submitDeviceResult(deps, mine, older.id, ok, { allowed: true, observedAt: checked(0) }),
    ).toBe(true);
    expect(await system.userDevice.findUniqueOrThrow({ where: { id: mine.id } })).toMatchObject({
      appUsageAccessAllowed: false,
      appUsageAccessObservedAt: new Date(latest),
      appUsageObservedAt: null,
    });
    expect((await effect(allowed.effectId)).result).toEqual(ok);
  });

  it("accepts usage without inventing an access check from an empty day or invalid metadata", async () => {
    const mine = await phone();
    const empty = { ...USAGE, apps: [] };
    for (const sample of [
      undefined,
      { allowed: true },
      { allowed: true, observedAt: new Date(0).toISOString() },
      { allowed: true, observedAt: new Date(Date.now() + 60_000).toISOString() },
    ]) {
      const row = await queueUsage(mine.id);
      await claimDeviceWork(db.prisma, mine);
      expect(await submitDeviceResult(deps, mine, row.id, empty, sample)).toBe(true);
    }
    const row = await queueUsage(mine.id);
    await claimDeviceWork(db.prisma, mine);
    const observedAt = new Date().toISOString();
    expect(
      await submitDeviceResult(deps, mine, row.id, empty, { allowed: false, observedAt }),
    ).toBe(true);
    const snapshot = () => system.userDevice.findUniqueOrThrow({ where: { id: mine.id } });
    expect(await snapshot()).toMatchObject({
      appUsageAccessAllowed: null,
      appUsageAccessObservedAt: null,
    });
    const valid = await queueUsage(mine.id);
    await claimDeviceWork(db.prisma, mine);
    const at = new Date().toISOString();
    expect(
      await submitDeviceResult(
        deps,
        mine,
        valid.id,
        { ...empty, to: at },
        { allowed: true, observedAt: at },
      ),
    ).toBe(true);
    expect(await snapshot()).toMatchObject({
      appUsageAccessAllowed: true,
      appUsageAccessObservedAt: new Date(at),
    });
  });
});
