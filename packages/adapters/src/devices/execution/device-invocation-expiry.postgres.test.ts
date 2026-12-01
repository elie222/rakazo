import { randomUUID } from "node:crypto";
import { deviceInvocationExpiryJob } from "@rakazo/adapter-kit";
import { AndroidAppUsageTodayRequest } from "@rakazo/contracts/android-app-usage-request";
import type { Prisma } from "@rakazo/db";
import {
  asSystem,
  createDb,
  createPool,
  provisionRuntimeRole,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  claimApprovedEffect,
  completeExternalEffect,
  resolveDuplicateEffectGate,
  settleUncertainEffect,
} from "../../approvals/approval-effect.js";
import { createBackgroundJobHandlers } from "../../runs/wakeups/background-job-handlers.js";
import {
  GraphileJobPublisher,
  GraphileJobWorkerHost,
  migrateJobQueue,
} from "../../runs/wakeups/wakeup.js";

import { getDesktopObserveGrant, manageDesktopObserveGrant } from "./desktop-observe-grant.js";
import {
  claimDesktopObserveInvocation,
  completeDesktopObserveInvocation,
  consumeDesktopObserveDelivery,
  refuseQueuedDesktopObserveInvocation,
  stageDesktopObserveInvocation,
} from "./desktop-observe-invocation.js";

const url = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;

describe.skipIf(!url || !ownerUrl)("device invocation deadline recovery", () => {
  const { prisma, pool } = createDb(url ?? "");
  const admin = createPool(ownerUrl ?? "");
  const system = asSystem(prisma);
  const jobs = new GraphileJobPublisher(pool, prisma);
  const handlers = createBackgroundJobHandlers({ prisma, jobs } as unknown as Parameters<
    typeof createBackgroundJobHandlers
  >[0]);
  const expire = (invocationId: string) => handlers["device.invocation-expire"]({ invocationId });
  const stamp = randomUUID();
  const userId = `${stamp}-user`;
  const spaceId = `${stamp}-space`;
  const deviceId = `${stamp}-device`;
  const tenant = <T>(fn: () => Promise<T>) => runAsTenant({ userId, spaceId }, fn);
  const request = {
    deviceId,
    ...AndroidAppUsageTodayRequest.parse({
      action: "android.app_usage.today",
      version: 1,
      input: { packageName: "org.example.usage" },
    }),
  };
  let runId: string;

  beforeAll(async () => {
    await migrateJobQueue(ownerUrl!);
    await provisionRuntimeRole(ownerUrl!, url!);
    await system.user.create({
      data: { id: userId, name: "Test owner", email: `${stamp}@example.test` },
    });
    await system.organization.create({
      data: { id: stamp, name: "Test org", slug: stamp, createdAt: new Date() },
    });
    await system.space.create({ data: { id: spaceId, organizationId: stamp, name: "Test space" } });
    const bot = await system.bot.create({
      data: {
        spaceId,
        userId,
        name: "Test bot",
        color: "ink",
        thread: { create: { userId, spaceId } },
      },
      include: { thread: true },
    });
    const threadId = bot.thread!.id;
    const task = await system.task.create({
      data: { spaceId, userId, botId: bot.id, threadId, prompt: "Test", status: "running" },
    });
    const run = await system.run.create({
      data: {
        spaceId,
        userId,
        botId: bot.id,
        threadId,
        taskId: task.id,
        status: "running",
        trigger: "user",
      },
    });
    runId = run.id;
    await system.userDevice.create({
      data: {
        id: deviceId,
        userId,
        name: "Test device",
        platform: "android",
        tokenHash: randomUUID(),
      },
    });
  });
  afterAll(async () => {
    try {
      await jobs.close();
      await prisma.$disconnect();
    } finally {
      await Promise.all([pool.end(), admin.end()]);
    }
  });

  function approval() {
    return tenant(() =>
      prisma.externalEffect.create({
        data: {
          runId,
          spaceId,
          request,
          kind: request.action,
          status: "approved",
          idempotencyKey: randomUUID(),
        },
      }),
    );
  }
  function receipt(effectId: string, deadline: Date) {
    const id: string = randomUUID();
    return {
      id,
      effectId,
      deviceId,
      userId,
      spaceId,
      runId,
      action: request.action,
      actionVersion: request.version,
      packageName: request.input.packageName,
      deadline,
    };
  }
  // Seed the transaction a future authorized owner must supply. Production exposes no intake.
  async function insertAndClaim(tx: Prisma.TransactionClient, data: ReturnType<typeof receipt>) {
    await tx.deviceInvocation.create({ data });
    expect(await claimApprovedEffect(tx, data.effectId)).toBe(true);
  }
  async function pair(delayMs = -1_000) {
    const effect = await approval();
    const data = receipt(effect.id, new Date(Date.now() + delayMs));
    await tenant(() => prisma.$transaction((tx) => insertAndClaim(tx, data)));
    return data;
  }
  async function job(id: string) {
    return (
      await admin.query<{ id: string; run_at: Date; attempts: number }>(
        "SELECT id, run_at, attempts FROM graphile_worker.jobs WHERE key = $1",
        [deviceInvocationExpiryJob(id, new Date()).replaceKey],
      )
    ).rows[0];
  }
  async function read(data: ReturnType<typeof receipt>) {
    return {
      invocation: await system.deviceInvocation.findUnique({ where: { id: data.id } }),
      effect: await system.externalEffect.findUniqueOrThrow({ where: { id: data.effectId } }),
    };
  }

  async function desktop(status: "approved" | "intended" = "approved") {
    const sessionId = randomUUID();
    const target = { userId, deviceId: randomUUID() };
    const proof = { sessionId, credentialDigest: randomUUID() };
    const lease = { owner: "observation-worker", fence: 1 };
    const deadline = new Date(Date.now() + 60_000);
    await system.run.update({
      where: { id: runId },
      data: { leaseOwner: lease.owner, leaseFence: lease.fence, leaseExpiresAt: deadline },
    });
    await system.session.create({
      data: { id: sessionId, userId, token: randomUUID(), expiresAt: deadline },
    });
    await system.userDevice.create({
      data: {
        id: target.deviceId,
        userId,
        name: "Test Desktop",
        platform: "win32",
        sessionId,
        tokenHash: proof.credentialDigest,
      },
    });
    const grant = (expected: string) =>
      manageDesktopObserveGrant(prisma, target, proof, { method: "PUT", expected });
    const revoke = () => manageDesktopObserveGrant(prisma, target, proof, { method: "DELETE" });
    const saved = await grant('"initial"');
    if (!saved || saved === "stale") throw new Error("Could not grant example observation");
    const revision = JSON.parse(saved.etag) as string;
    const request = { computerId: target.deviceId, app: "Test App", query: "Example" };
    const effect = await tenant(() =>
      prisma.externalEffect.create({
        data: {
          runId,
          spaceId,
          kind: "user_computer_observe",
          desktopObserveGrantRevision: revision,
          request,
          status,
          idempotencyKey: randomUUID(),
        },
      }),
    );
    const scope = { userId, spaceId, runId, effectId: effect.id, lease, request };
    const stage = () => stageDesktopObserveInvocation(prisma, scope, status, deadline);
    const { botId } = await system.run.findUniqueOrThrow({
      where: { id: runId },
      select: { botId: true },
    });
    const receive = (id: string, patch: { botId?: string; app?: string } = {}) =>
      runAsSystem("test native observation claim", () =>
        prisma.$transaction((tx) =>
          consumeDesktopObserveDelivery(tx, target, () => getDesktopObserveGrant(tx, target), {
            invocationId: id,
            runId,
            botId,
            app: request.app,
            query: request.query,
            ...patch,
          }),
        ),
      );
    return { scope, stage, grant, revoke, deadline, receive, revision };
  }

  it("stages the same granted observation once, claims once, and preserves the legacy result", async () => {
    const { scope, stage, receive } = await desktop("intended");
    const attempts = await Promise.all([stage(), stage()]);
    const [id] = attempts.filter((result) => result !== null);
    expect(attempts.filter(Boolean)).toHaveLength(1);
    expect(
      (
        await admin.query("SELECT task_identifier FROM graphile_worker.jobs WHERE key = $1", [
          deviceInvocationExpiryJob(id!, new Date()).replaceKey,
        ])
      ).rows,
    ).toEqual([{ task_identifier: "device.invocation-expire.v2" }]);
    expect(await receive(id!)).toBe(false);
    const other = { ...scope, request: { ...scope.request, query: "Different" } };
    expect(await claimDesktopObserveInvocation(prisma, other, id!)).toBe(false);
    const claims = await Promise.all([
      claimDesktopObserveInvocation(prisma, scope, id!),
      claimDesktopObserveInvocation(prisma, scope, id!),
    ]);
    expect(claims.sort()).toEqual([false, true]);
    const summary = { app: "Test App", title: "Example", width: 12, height: 20 };
    expect(
      await completeDesktopObserveInvocation(prisma, scope, id!, { ...summary, tree: "example" }),
    ).toBe(false);
    expect(await completeDesktopObserveInvocation(prisma, other, id!, summary)).toBe(false);
    expect(await completeDesktopObserveInvocation(prisma, scope, id!, summary)).toBe(false);
    expect(await receive(id!, { botId: "wrong-bot" })).toBe(false);
    expect(await receive(id!, { app: "other-app" })).toBe(false);
    expect((await Promise.all([receive(id!), receive(id!)])).sort()).toEqual([false, true]);
    expect(await completeDesktopObserveInvocation(prisma, scope, id!, summary)).toBe(true);
    expect(await completeDesktopObserveInvocation(prisma, scope, id!, summary)).toBe(false);
    const effect = await system.externalEffect.findUniqueOrThrow({ where: { id: scope.effectId } });
    expect(resolveDuplicateEffectGate(effect, "user_computer_observe")).toMatchObject({
      action: "return",
      result: summary,
    });
  });

  it("refuses missing grants, stale leases, and a replacement grant on the same device", async () => {
    const absent = await desktop();
    await absent.revoke();
    expect(await absent.stage()).toBeNull();
    expect(
      await system.externalEffect.findUnique({ where: { id: absent.scope.effectId } }),
    ).toMatchObject({
      status: "completed",
      result: { outcome: "not_started" },
    });
    const { scope, grant, revoke, stage } = await desktop();
    const id = await stage();
    expect(id).toBeTruthy();
    expect(
      await claimDesktopObserveInvocation(
        prisma,
        { ...scope, lease: { ...scope.lease, fence: 2 } },
        id!,
      ),
    ).toBe(false);
    const disabled = await revoke();
    if (!disabled || disabled === "stale")
      throw new Error("Could not revoke observation in fixture");
    await grant(disabled.etag);
    expect(await claimDesktopObserveInvocation(prisma, scope, id!)).toBe(false);
    expect(await system.externalEffect.findUnique({ where: { id: scope.effectId } })).toMatchObject(
      {
        status: "completed",
        result: { outcome: "not_started" },
      },
    );
    expect(await system.deviceInvocation.findUnique({ where: { id: id! } })).toMatchObject({
      phase: "expired",
    });
  });

  it("pins the grant before app approval and refuses a regrant on the same computer", async () => {
    const waiting = await desktop();
    await expect(
      system.externalEffect.create({
        data: {
          runId,
          spaceId,
          kind: "user_computer_act",
          status: "intended",
          request: {},
          desktopObserveGrantRevision: waiting.revision,
          idempotencyKey: randomUUID(),
        },
      }),
    ).rejects.toThrow(/desktop_observe_effect_kind/);
    const disabled = await waiting.revoke();
    if (!disabled || disabled === "stale") throw new Error("Could not revoke example grant");
    await waiting.grant(disabled.etag);
    // Even a writer bypassing admission cannot arm a stale approval and its expiry job.
    const { scope, deadline, revision } = waiting;
    await expect(
      runAsSystem("test the deferred desktop binding", () =>
        prisma.$transaction(async (tx) => {
          await tx.deviceInvocation.create({
            data: {
              effectId: scope.effectId,
              runId,
              spaceId,
              userId,
              deviceId: scope.request.computerId,
              action: "user_computer_observe",
              actionVersion: 1,
              desktopApp: scope.request.app,
              desktopQuery: scope.request.query,
              desktopLeaseOwner: scope.lease.owner,
              desktopLeaseFence: scope.lease.fence,
              desktopGrantEpoch: revision,
              deadline,
            },
          });
          await claimApprovedEffect(tx, scope.effectId);
        }),
      ),
    ).rejects.toThrow(/atomic effect claim/);
    expect(await waiting.stage()).toBeNull();
    expect(
      await system.externalEffect.findUniqueOrThrow({ where: { id: waiting.scope.effectId } }),
    ).toMatchObject({
      desktopObserveGrantRevision: waiting.revision,
      status: "completed",
      result: { outcome: "not_started" },
    });
    expect(
      await system.deviceInvocation.findUnique({ where: { effectId: waiting.scope.effectId } }),
    ).toBeNull();
    await expect(
      system.externalEffect.update({
        where: { id: waiting.scope.effectId },
        data: {
          desktopObserveGrantRevision: randomUUID(),
        },
      }),
    ).rejects.toThrow(/original desktop observation binding/);
  });

  it("keeps a definitive offline refusal in the original shape without claiming a delivery", async () => {
    const { scope, stage } = await desktop();
    const id = await stage();
    const result = { error: "The selected computer is disconnected." };
    expect(await refuseQueuedDesktopObserveInvocation(prisma, scope, id!, result)).toBe(true);
    expect(await claimDesktopObserveInvocation(prisma, scope, id!)).toBe(false);
    await handlers["device.invocation-expire.v2"]({ invocationId: id! });
    expect(await system.deviceInvocation.findUnique({ where: { id: id! } })).toMatchObject({
      phase: "expired",
    });
    expect(await system.externalEffect.findUnique({ where: { id: scope.effectId } })).toMatchObject(
      { status: "completed", result },
    );
  });

  it("rejects a late desktop reply and recovers the claimed and never-dispatched effects separately", async () => {
    const claimed = await desktop();
    const queued = await desktop();
    const deadline = new Date(Date.now() + 2_000);
    const stage = (scope: typeof claimed.scope) =>
      stageDesktopObserveInvocation(prisma, scope, "approved", deadline);
    const [claimedId, queuedId] = await Promise.all([stage(claimed.scope), stage(queued.scope)]);
    expect(await claimDesktopObserveInvocation(prisma, claimed.scope, claimedId!)).toBe(true);
    await handlers["device.invocation-expire.v2"]({ invocationId: queuedId! });
    expect((await job(queuedId!))?.run_at).toEqual(deadline);
    await admin.query(
      "SELECT pg_sleep(GREATEST(EXTRACT(epoch FROM $1::timestamptz - clock_timestamp()),0) + 0.02)",
      [deadline],
    );
    expect(
      await completeDesktopObserveInvocation(prisma, claimed.scope, claimedId!, {
        app: "Test App",
      }),
    ).toBe(false);
    for (const id of [claimedId, queuedId]) {
      await handlers["device.invocation-expire.v2"]({ invocationId: id! });
    }
    expect(
      await system.externalEffect.findUnique({ where: { id: queued.scope.effectId } }),
    ).toMatchObject({
      status: "completed",
      result: { outcome: "not_started" },
    });
    expect(
      await system.externalEffect.findUnique({ where: { id: claimed.scope.effectId } }),
    ).toMatchObject({
      status: "uncertain",
      result: { uncertain: true },
    });
    expect(await claimDesktopObserveInvocation(prisma, claimed.scope, claimedId!)).toBe(false);
  });

  it("requires the exact approval, atomic claim and one queue entry, and rolls all three back together", async () => {
    const effect = await approval();
    const data = receipt(effect.id, new Date(Date.now() + 60_000));
    await expect(
      tenant(() => prisma.$transaction((tx) => tx.deviceInvocation.create({ data }))),
    ).rejects.toThrow(/atomic effect claim/);
    await expect(
      tenant(() =>
        prisma.$transaction((tx) =>
          insertAndClaim(tx, { ...data, packageName: "org.example.other" }),
        ),
      ),
    ).rejects.toThrow(/original binding/);
    await expect(
      tenant(() =>
        prisma.$transaction(async (tx) => {
          await insertAndClaim(tx, data);
          await tx.$executeRawUnsafe("SET CONSTRAINTS arm_device_invocation_expiry IMMEDIATE");
          const scheduled = await tx.$queryRaw<
            { payload: { invocationId: string } }[]
          >`SELECT payload FROM graphile_worker._private_jobs WHERE key = ${deviceInvocationExpiryJob(data.id, data.deadline).replaceKey}`;
          expect(scheduled).toEqual([{ payload: { invocationId: data.id } }]);
          throw new Error("rollback after enqueue");
        }),
      ),
    ).rejects.toThrow("rollback after enqueue");
    expect(await read(data)).toMatchObject({ invocation: null, effect: { status: "approved" } });
    expect(await job(data.id)).toBeUndefined();
    // A real Graphile add_job refusal during commit also rolls the approval back.
    const longId = "x".repeat(513);
    await expect(
      tenant(() => prisma.$transaction((tx) => insertAndClaim(tx, { ...data, id: longId }))),
    ).rejects.toThrow(/jobs_key_check/);
    expect(await read({ ...data, id: longId })).toMatchObject({
      invocation: null,
      effect: { status: "approved" },
    });

    const attempts = await Promise.allSettled(
      [data, { ...data, id: randomUUID() }].map((row) =>
        tenant(() => prisma.$transaction((tx) => insertAndClaim(tx, row))),
      ),
    );
    expect(attempts.filter((a) => a.status === "fulfilled")).toHaveLength(1);
    const rows = await system.deviceInvocation.findMany({ where: { effectId: effect.id } });
    expect(rows).toHaveLength(1);
    expect(await job(rows[0]!.id)).toMatchObject({ run_at: data.deadline });
    expect(await system.externalEffect.findUnique({ where: { id: effect.id } })).toMatchObject({
      status: "executing",
    });
  });

  it("isolates both tenant dimensions and rejects an executing effect without an invocation", async () => {
    const data = await pair(60_000);
    for (const other of [
      { userId, spaceId: stamp },
      { spaceId, userId: stamp },
    ]) {
      await runAsTenant(other, async () => {
        expect(await prisma.deviceInvocation.findUnique({ where: { id: data.id } })).toBeNull();
        expect(
          (
            await prisma.deviceInvocation.updateMany({
              where: { id: data.id },
              data: { phase: "claimed" },
            })
          ).count,
        ).toBe(0);
      });
    }
    const effect = await approval();
    const foreign = { userId: stamp, spaceId };
    await expect(
      runAsTenant(foreign, () =>
        prisma.$transaction((tx) =>
          tx.deviceInvocation.create({
            data: { ...receipt(effect.id, data.deadline), ...foreign },
          }),
        ),
      ),
    ).rejects.toThrow(/matching approved device effect/);

    expect(
      await tenant(() => prisma.$transaction((tx) => claimApprovedEffect(tx, effect.id))),
    ).toBe(true);
    await expect(
      tenant(() =>
        prisma.$transaction((tx) =>
          tx.deviceInvocation.create({ data: receipt(effect.id, data.deadline) }),
        ),
      ),
    ).rejects.toThrow(/matching approved device effect/);
    await expect(
      system.deviceInvocation.update({ where: { id: data.id }, data: { deadline: new Date(0) } }),
    ).rejects.toThrow(/Invalid device invocation transition/);
    expect((await read(data)).invocation?.deadline).toEqual(data.deadline);
  });

  it("rolls the effect terminal update back when PostgreSQL refuses the paired receipt update", async () => {
    const data = await pair();
    let completedEffects = 0;
    // Exercise the actual handler and CAS. The immutable deadline constraint rejects only
    // the second write, after the first update succeeded on this same connection.
    const fault = prisma.$extends({
      query: {
        externalEffect: {
          async updateMany({ args, query }) {
            const written = await query(args);
            completedEffects += written.count;
            return written;
          },
        },
        deviceInvocation: {
          updateMany({ args, query }) {
            return query({ ...args, data: { ...args.data, deadline: new Date(0) } });
          },
        },
      },
    });
    const checked = createBackgroundJobHandlers({ prisma: fault, jobs } as unknown as Parameters<
      typeof createBackgroundJobHandlers
    >[0]);
    await expect(checked["device.invocation-expire"]({ invocationId: data.id })).rejects.toThrow(
      /Invalid device invocation transition/,
    );
    expect(completedEffects).toBe(1);
    expect(await read(data)).toMatchObject({
      invocation: { phase: "queued" },
      effect: { status: "executing", result: null },
    });
    await expire(data.id);
    expect(await read(data)).toMatchObject({
      invocation: { phase: "expired" },
      effect: { status: "completed" },
    });
  });

  it("keeps existing completed evidence and cannot settle an effect whose original request changed", async () => {
    const completed = await pair();
    expect(
      await tenant(() =>
        prisma.$transaction((tx) =>
          completeExternalEffect(tx, completed.effectId, "executing", { observed: true }),
        ),
      ),
    ).toBe(true);
    await expire(completed.id);
    expect(await read(completed)).toMatchObject({
      invocation: { phase: "queued" },
      effect: { status: "completed", result: { observed: true } },
    });
    const changed = await pair();
    await system.externalEffect.update({
      where: { id: changed.effectId },
      data: { request: { ...request, input: { packageName: "org.example.other" } } },
    });
    await expire(changed.id);
    expect(await read(changed)).toMatchObject({
      invocation: { phase: "queued" },
      effect: { status: "executing", result: null },
    });
    await system.externalEffect.update({
      where: { id: changed.effectId },
      data: { request: { deviceId, version: 2 } },
    });
    await expire(changed.id);
    expect(await read(changed)).toMatchObject({
      invocation: { phase: "queued" },
      effect: { status: "executing", result: null },
    });
  });

  it.each(["queued", "claimed"] as const)(
    "reconciles a matching %s receipt to existing uncertainty without rewriting the effect",
    async (phase) => {
      const data = await pair(60_000);
      if (phase === "claimed") {
        await system.deviceInvocation.update({ where: { id: data.id }, data: { phase } });
      }
      await tenant(() =>
        prisma.$transaction((tx) => settleUncertainEffect(tx, data.effectId, data.action)),
      );
      const before = await read(data);
      expect(before).toMatchObject({
        invocation: { phase },
        effect: { status: "uncertain", result: { uncertain: true } },
      });
      const enqueue = vi.spyOn(jobs, "enqueueIn");
      await Promise.all([expire(data.id), expire(data.id)]);
      expect(await read(data)).toEqual({
        invocation: { ...before.invocation, phase: "uncertain" },
        effect: before.effect,
      });
      expect(enqueue).not.toHaveBeenCalled();
    },
  );

  it("does not infer uncertainty for a queued receipt or accept mismatched effect evidence", async () => {
    const data = await pair();
    const markUncertain = () =>
      system.deviceInvocation.update({ where: { id: data.id }, data: { phase: "uncertain" } });
    await expect(markUncertain()).rejects.toThrow(/matching uncertain device effect/);
    await tenant(() =>
      prisma.$transaction((tx) => settleUncertainEffect(tx, data.effectId, data.action)),
    );
    await system.externalEffect.update({
      where: { id: data.effectId },
      data: { request: { ...request, input: { packageName: "org.example.other" } } },
    });
    const before = await read(data);
    await expire(data.id);
    expect(await read(data)).toEqual(before);
    await expect(markUncertain()).rejects.toThrow(/matching uncertain device effect/);
  });

  it("settles only once after a possible claim and refuses a later generic completion", async () => {
    const data = await pair();
    await system.deviceInvocation.update({ where: { id: data.id }, data: { phase: "claimed" } });
    await Promise.all([expire(data.id), expire(data.id)]);
    expect(
      await tenant(() =>
        prisma.$transaction((tx) =>
          completeExternalEffect(tx, data.effectId, "executing", { observed: true }),
        ),
      ),
    ).toBe(false);
    const { effect, invocation } = await read(data);
    expect(invocation?.phase).toBe("uncertain");
    expect(effect.status).toBe("uncertain");
    expect(resolveDuplicateEffectGate(effect, data.action)).toMatchObject({
      action: "return",
      result: { uncertain: true },
    });
  });

  it("uses database time after waiting for a lock across the original deadline", async () => {
    const data = await pair(2_500);
    const holder = await admin.connect();
    let pending: Promise<void> | undefined;
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM device_invocations WHERE id=$1 FOR UPDATE", [data.id]);
      pending = expire(data.id);
      await vi.waitFor(
        async () => {
          const { rows } = await holder.query(
            "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS blocked, clock_timestamp() < $1 AS early",
            [data.deadline],
          );
          expect(rows[0]).toEqual({ blocked: true, early: true });
        },
        { timeout: 2_000, interval: 20 },
      );
      await holder.query(
        "SELECT pg_sleep(GREATEST(EXTRACT(epoch FROM $1::timestamptz - clock_timestamp()),0) + 0.02)",
        [data.deadline],
      );
      await holder.query("COMMIT");
      await pending;
      const { effect, invocation } = await read(data);
      expect(invocation?.phase).toBe("expired");
      expect(resolveDuplicateEffectGate(effect, data.action)).toEqual({
        action: "return",
        result: { outcome: "not_started" },
      });
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
      if (pending) await Promise.allSettled([pending]);
    }
  });

  it("replaces an early final attempt at the same deadline and a restarted maintenance host settles it", async () => {
    const data = await pair(5_000);
    await jobs.enqueue({ ...deviceInvocationExpiryJob(data.id, new Date(0)), maxAttempts: 1 });
    const early = await job(data.id);
    expect(early).toBeDefined();
    const host = () =>
      new GraphileJobWorkerHost(pool, {
        workload: "maintenance",
        concurrency: 1,
        pollInterval: 25,
      });
    const first = host();
    try {
      await first.start(handlers);
      await vi.waitFor(
        async () => {
          const replacement = await job(data.id);
          expect(replacement?.id).not.toBe(early!.id);
          expect(replacement).toMatchObject({ run_at: data.deadline, attempts: 0 });
        },
        { timeout: 4_500, interval: 25 },
      );
    } finally {
      await first.stop();
    }
    expect((await read(data)).invocation?.phase).toBe("queued");
    const next = host();
    try {
      await next.start(handlers);
      await vi.waitFor(
        async () => {
          expect(await read(data)).toMatchObject({
            invocation: { phase: "expired" },
            effect: { status: "completed", result: { outcome: "not_started" } },
          });
          expect(await job(data.id)).toBeUndefined();
        },
        { timeout: 12_000, interval: 40 },
      );
    } finally {
      await next.stop();
    }
  });
});
