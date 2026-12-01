import { randomUUID } from "node:crypto";
import { deviceInvocationExpiryJob } from "@rakazo/adapter-kit";
import { AndroidAppUsageTodayRequest } from "@rakazo/contracts/android-app-usage-request";
import { desktopInvocationEffectKind } from "@rakazo/contracts/user-devices";
import { deferred } from "@rakazo/core/test-async";
import type { Prisma } from "@rakazo/db";
import {
  answerRunInput,
  asSystem,
  createDb,
  createPool,
  createThreadMessage,
  provisionRuntimeRole,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  claimApprovedEffect,
  claimIntendedEffect,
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

import {
  DesktopActionInFlightError,
  desktopEnrollment,
  getDesktopGrant,
  getDesktopObserveGrant,
  manageDesktopGrant,
  manageDesktopObserveGrant,
} from "./desktop-observe-grant.js";
import {
  claimDesktopInvocation,
  completeDesktopInvocation,
  consumeDesktopActDelivery,
  consumeDesktopObserveDelivery,
  consumeDesktopShellDelivery,
  refuseQueuedDesktopInvocation,
  stageDesktopInvocation,
} from "./desktop-observe-invocation.js";

const url = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;

describe.skipIf(!url || !ownerUrl)("device invocation deadline recovery", () => {
  const { prisma, pool } = createDb(url ?? "");
  const admin = createPool(ownerUrl ?? "");
  async function waitForDeadline(deadline: Date) {
    await vi.waitFor(
      async () => {
        const { rows } = await admin.query<{ due: boolean }>(
          "SELECT clock_timestamp() >= $1::timestamptz AS due",
          [deadline],
        );
        expect(rows[0]?.due).toBe(true);
      },
      { timeout: 5_000, interval: 25 },
    );
  }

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
  async function job(
    id: string,
    name: "device.invocation-expire" | "device.invocation-expire.v5" = "device.invocation-expire",
  ) {
    return (
      await admin.query<{ id: string; run_at: Date; attempts: number; task_identifier: string }>(
        "SELECT id, run_at, attempts, task_identifier FROM graphile_worker.jobs WHERE key = $1",
        [deviceInvocationExpiryJob(id, new Date(), name).replaceKey],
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
          kind: desktopInvocationEffectKind("user_computer_observe"),
          desktopObserveGrantRevision: revision,
          request,
          status,
          idempotencyKey: randomUUID(),
        },
      }),
    );
    const scope = { userId, spaceId, runId, effectId: effect.id, lease, request };
    const stage = () => stageDesktopInvocation(prisma, scope, status, deadline);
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
    return { scope, stage, grant, revoke, deadline, receive, revision, target, proof, botId };
  }

  // Use the same card-answer transaction as a signed-in chat, including encrypted blocks.
  async function desktopApprovalCard(effectId: string, sessionId: string) {
    const run = await system.run.findUniqueOrThrow({ where: { id: runId } });
    const { threadId, botId } = run;
    const source = await tenant(() =>
      createThreadMessage(prisma, {
        threadId,
        botId,
        authorUserId: userId,
        role: "user",
        blocks: [{ kind: "text", text: "Wait in the test app." }],
      }),
    );
    const card = await tenant(() =>
      createThreadMessage(prisma, {
        threadId,
        runId,
        botId,
        role: "bot",
        blocks: [
          {
            kind: "ask",
            text: "Allow this action?",
            status: "pending",
            actions: [
              { id: "allow", label: "Allow" },
              { id: "deny", label: "Deny" },
            ],
            approvalEffectId: effectId,
          },
        ],
      }),
    );
    await system.run.update({
      where: { id: runId },
      data: { status: "waiting_input", sourceMessageId: source.id },
    });
    return {
      answer: (ownerChatSessionId: string | undefined = sessionId, answer = "allow") =>
        tenant(() =>
          answerRunInput(prisma, {
            spaceId,
            threadId,
            runId,
            messageId: card.id,
            answeredByUserId: userId,
            answer,
            ownerChatSessionId,
          }),
        ),
      resume: () => system.run.update({ where: { id: runId }, data: { status: "running" } }),
    };
  }

  it("keeps legacy workers off enrolled targets across deployment and leaves explicit other targets usable", async () => {
    const { target, proof } = await desktop();
    const other = await desktop();
    const action = "user_computer_act";
    const legacy = (computerId?: string, kind = action) =>
      tenant(() =>
        prisma.externalEffect.create({
          data: {
            spaceId,
            runId,
            kind,
            status: "intended",
            idempotencyKey: randomUUID(),
            request: {
              ...(kind === action
                ? { app: "Test App", actions: [{ kind: "wait", ms: 0 }] }
                : { command: "pwd" }),
              ...(computerId ? { computerId } : {}),
            },
          },
        }),
      );
    const claim = (id: string) =>
      tenant(() => prisma.externalEffect.update({ where: { id }, data: { status: "executing" } }));
    const grant = () =>
      manageDesktopGrant(prisma, target, proof, { method: "PUT", expected: '"initial"' }, action);
    const shell = "user_computer_shell";
    const inFlight = await legacy(target.deviceId, shell);
    const oldWorker = await admin.connect();
    try {
      await oldWorker.query("BEGIN");
      await oldWorker.query("UPDATE external_effects SET status='executing' WHERE id=$1", [
        inFlight.id,
      ]);
      const enable = expect(grant()).rejects.toBeInstanceOf(DesktopActionInFlightError);
      await vi.waitFor(async () => {
        const { rows } = await oldWorker.query(
          "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS blocked",
        );
        expect(rows[0].blocked).toBe(true);
      });
      await oldWorker.query("COMMIT");
      await enable;
    } finally {
      await oldWorker.query("ROLLBACK");
      oldWorker.release();
    }
    expect(await desktopEnrollment(prisma, target, action)).toBeNull();
    await tenant(() =>
      prisma.externalEffect.update({
        where: { id: inFlight.id },
        data: { status: "completed", result: { completed: 1 } },
      }),
    );
    // A pending legacy card must remain answerable and its approval usable after a refused switch.
    const pending = await legacy(target.deviceId, shell);
    const card = await desktopApprovalCard(pending.id, proof.sessionId);
    await expect(grant()).rejects.toBeInstanceOf(DesktopActionInFlightError);
    // An older API may insert its grant directly. The database enforces the same boundary.
    await expect(
      system.desktopActionV1Grant.create({
        data: {
          ...proof,
          deviceId: target.deviceId,
          action,
          revision: randomUUID(),
          allowed: true,
        },
      }),
    ).rejects.toThrow(/Finish the pending desktop action/);
    await expect(
      manageDesktopGrant(prisma, target, proof, { method: "DELETE" }, action),
    ).rejects.toBeInstanceOf(DesktopActionInFlightError);
    expect(await desktopEnrollment(prisma, target, action)).toBeNull();
    expect(await card.answer()).toBe(true);
    await expect(grant()).rejects.toBeInstanceOf(DesktopActionInFlightError);
    await card.resume();
    await claim(pending.id);
    await tenant(() =>
      prisma.externalEffect.update({ where: { id: pending.id }, data: { status: "completed" } }),
    );
    // A pending default can reach this device. The old card's denial releases the route.
    const pendingDefault = await legacy();
    const defaultCard = await desktopApprovalCard(pendingDefault.id, proof.sessionId);
    await expect(grant()).rejects.toBeInstanceOf(DesktopActionInFlightError);
    expect(await defaultCard.answer(proof.sessionId, "deny")).toBe(true);
    await defaultCard.resume();
    // An abandoned card on a terminal run can no longer be answered.
    const { threadId, botId, taskId } = await system.run.findUniqueOrThrow({
      where: { id: runId },
    });
    const stopped = await system.run.create({
      data: { threadId, botId, taskId, spaceId, userId, trigger: "user", status: "cancelled" },
    });
    await system.externalEffect.create({
      data: {
        runId: stopped.id,
        spaceId,
        kind: action,
        status: "intended",
        request: { computerId: target.deviceId },
        idempotencyKey: randomUUID(),
      },
    });
    // A write on a different, explicitly selected device does not block enrollment.
    await claim((await legacy(other.target.deviceId)).id);
    expect(await grant()).toMatchObject({ allowed: true });
    await system.run.update({ where: { id: runId }, data: { trigger: "routine" } });
    for (const old of [pending, pendingDefault])
      await expect(claim(old.id)).rejects.toThrow(/explicitly bound invocation/);
    await expect(legacy(target.deviceId)).rejects.toThrow(/explicitly bound invocation/);
    await expect(legacy()).rejects.toThrow(/explicitly bound invocation/);
    await expect(legacy(target.deviceId, shell)).rejects.toThrow(/explicitly bound invocation/);
    expect(await desktopEnrollment(prisma, target, shell)).toBeTruthy();
    expect(await manageDesktopGrant(prisma, target, proof, { method: "GET" }, shell)).toEqual({
      allowed: false,
      configured: true,
      etag: '"initial"',
    });
    expect(
      await runAsSystem("check independently authorized shell", () =>
        prisma.$transaction((tx) => getDesktopGrant(tx, target, proof, shell)),
      ),
    ).toBeNull();
    await claim((await legacy(other.target.deviceId)).id);
    await claim((await legacy("this-computer")).id);
    await manageDesktopGrant(prisma, target, proof, { method: "DELETE" }, action);
    await expect(legacy(target.deviceId)).rejects.toThrow(/explicitly bound invocation/);
    await system.run.update({ where: { id: runId }, data: { trigger: "user" } });
    // Keep independent scenarios independent: the other device has only legacy writes.
    await system.externalEffect.updateMany({
      where: { runId, kind: action, status: "executing" },
      data: { status: "completed" },
    });
  });

  it("requires the exact act grant and consumes the approved action sequence once", async () => {
    // This pairing is already enrolled for observation.
    const base = await desktop();
    const { target, proof, deadline, botId } = base;
    const action = "user_computer_act";
    const actions = [
      { kind: "wait" as const, ms: 0 },
      { kind: "wait" as const, ms: 1 },
    ];
    const request = { computerId: target.deviceId, app: "Test App", actions };
    expect(await desktopEnrollment(prisma, target, action)).toBeNull();
    const effectFor = (revision: string) =>
      tenant(() =>
        prisma.externalEffect.create({
          data: {
            runId,
            spaceId,
            kind: desktopInvocationEffectKind(action),
            desktopActionGrantRevision: revision,
            request,
            status: "intended",
            idempotencyKey: randomUUID(),
          },
        }),
      );
    const observeOnly = await effectFor(base.revision);
    const observeCard = await desktopApprovalCard(observeOnly.id, proof.sessionId);
    expect(await observeCard.answer()).toBe(true);
    await observeCard.resume();
    expect(
      await stageDesktopInvocation(
        prisma,
        { ...base.scope, request, effectId: observeOnly.id },
        "approved",
        deadline,
      ),
    ).toBeNull();
    expect(
      (await system.externalEffect.findUniqueOrThrow({ where: { id: observeOnly.id } })).result,
    ).toMatchObject({ outcome: "not_started" });
    const actGrant = await manageDesktopGrant(
      prisma,
      target,
      proof,
      { method: "PUT", expected: '"initial"' },
      action,
    );
    if (!actGrant || actGrant === "stale") throw new Error("Missing desktop act grant");
    const revision = JSON.parse(actGrant.etag) as string;
    expect(revision).not.toBe(base.revision);
    const effect = await effectFor(revision);
    const scope = { ...base.scope, request, effectId: effect.id };
    expect(await stageDesktopInvocation(prisma, scope, "intended", deadline)).toBeNull();
    const auto = await effectFor(revision);
    await expect(
      system.externalEffect.update({ where: { id: auto.id }, data: { status: "approved" } }),
    ).rejects.toThrow(/original approval card/);
    expect(
      await stageDesktopInvocation(prisma, { ...scope, effectId: auto.id }, "approved", deadline),
    ).toBeNull();
    const card = await desktopApprovalCard(effect.id, proof.sessionId);
    expect(await card.answer(randomUUID())).toBe(false);
    expect(await card.answer(proof.sessionId, "always")).toBe(false);
    await system.run.update({ where: { id: runId }, data: { trigger: "routine" } });
    expect(await card.answer()).toBe(false);
    await system.run.update({ where: { id: runId }, data: { trigger: "follow_up" } });
    expect(await card.answer()).toBe(true);
    await card.resume();
    await expect(
      tenant(() => prisma.$transaction((tx) => claimApprovedEffect(tx, effect.id))),
    ).rejects.toThrow(/requires its approved invocation/);
    await system.run.update({ where: { id: runId }, data: { trigger: "routine" } });
    expect(await stageDesktopInvocation(prisma, scope, "approved", deadline)).toBeNull();
    await system.run.update({ where: { id: runId }, data: { trigger: "user" } });
    const id = await stageDesktopInvocation(prisma, scope, "approved", deadline);
    if (!id) throw new Error("Missing desktop act receipt");
    const receive = (steps: typeof actions) =>
      runAsSystem("test native act claim", () =>
        prisma.$transaction((tx) =>
          consumeDesktopActDelivery(tx, target, () => getDesktopGrant(tx, target, proof, action), {
            invocationId: id,
            runId,
            botId,
            app: request.app,
            actions: steps,
          }),
        ),
      );
    expect((await job(id, "device.invocation-expire.v5"))?.task_identifier).toBe(
      "device.invocation-expire.v5",
    );
    expect(
      await claimDesktopInvocation(
        prisma,
        { ...scope, request: { ...request, actions: actions.slice(1) } },
        id,
      ),
    ).toBe(false);
    expect(await claimDesktopInvocation(prisma, scope, id)).toBe(true);
    expect(
      await completeDesktopInvocation(prisma, scope, id, { completed: 0, error: "stopped" }),
    ).toBe(false);
    expect(await receive([...actions].reverse())).toBe(false);
    expect(await base.receive(id)).toBe(false);
    expect((await Promise.all([receive(actions), receive(actions)])).sort()).toEqual([false, true]);
    expect(
      await completeDesktopInvocation(prisma, scope, id, { app: request.app, tree: "private" }),
    ).toBe(false);
    expect(await completeDesktopInvocation(prisma, scope, id, { error: "Driver stopped" })).toBe(
      false,
    );
    expect(await completeDesktopInvocation(prisma, scope, id, { completed: 3 })).toBe(false);
    expect(
      await completeDesktopInvocation(prisma, scope, id, { completed: 1, error: "stopped" }),
    ).toBe(true);
    await manageDesktopGrant(prisma, target, proof, { method: "DELETE" }, action);
    expect(await desktopEnrollment(prisma, target, "user_computer_observe")).toBe(base.revision);
    const revoked = await effectFor(revision);
    const revokeCard = await desktopApprovalCard(revoked.id, proof.sessionId);
    expect(await revokeCard.answer()).toBe(true);
    await revokeCard.resume();
    expect(
      await stageDesktopInvocation(
        prisma,
        { ...scope, effectId: revoked.id },
        "approved",
        deadline,
      ),
    ).toBeNull();
  });

  it("binds shell text, working directory and timeout to one owner's approval on Linux", async () => {
    const base = await desktop();
    const { target, proof, deadline, botId } = base;
    const shell = "user_computer_shell";
    await system.userDevice.update({ where: { id: target.deviceId }, data: { platform: "linux" } });
    const grant = await manageDesktopGrant(
      prisma,
      target,
      proof,
      { method: "PUT", expected: '"initial"' },
      shell,
    );
    if (!grant || grant === "stale") throw new Error("Missing shell grant");
    const approvedShell = { command: "pwd", cwd: "example", timeoutMs: 1000 };
    const request = { computerId: target.deviceId, ...approvedShell };
    const effect = await tenant(() =>
      prisma.externalEffect.create({
        data: {
          runId,
          spaceId,
          kind: desktopInvocationEffectKind(shell),
          status: "intended",
          idempotencyKey: randomUUID(),
          request,
          desktopActionGrantRevision: JSON.parse(grant.etag),
        },
      }),
    );
    const scope = { ...base.scope, effectId: effect.id, request };
    expect(await stageDesktopInvocation(prisma, scope, "intended", deadline)).toBeNull();
    const card = await desktopApprovalCard(effect.id, proof.sessionId);
    expect(await card.answer()).toBe(true);
    await card.resume();
    const id = await stageDesktopInvocation(prisma, scope, "approved", deadline);
    if (!id) throw new Error("Missing shell receipt");
    expect((await job(id, "device.invocation-expire.v5"))?.task_identifier).toBe(
      "device.invocation-expire.v5",
    );
    expect(await claimDesktopInvocation(prisma, scope, id)).toBe(true);
    const receive = (change: Partial<typeof approvedShell> = {}) =>
      runAsSystem("test paired shell claim", () =>
        prisma.$transaction((tx) =>
          consumeDesktopShellDelivery(tx, target, () => getDesktopGrant(tx, target, proof, shell), {
            invocationId: id,
            runId,
            botId,
            approvedShell: { ...approvedShell, ...change },
          }),
        ),
      );
    expect(await receive({ command: "echo example" })).toBe(false);
    expect(await receive({ cwd: "other" })).toBe(false);
    expect(await receive({ timeoutMs: 1001 })).toBe(false);
    const result = { stdout: "example", stderr: "", code: 0 };
    expect(await completeDesktopInvocation(prisma, scope, id, result)).toBe(false);
    expect((await Promise.all([receive(), receive()])).sort()).toEqual([false, true]);
    expect(await completeDesktopInvocation(prisma, scope, id, { error: "Disconnected" })).toBe(
      false,
    );
    expect(await completeDesktopInvocation(prisma, scope, id, result)).toBe(true);
    const receipt = await system.deviceInvocation.findUniqueOrThrow({ where: { id } });
    expect(receipt.desktopRequestDigest).toHaveLength(32);
    expect(receipt).toMatchObject({ desktopApp: null, desktopQuery: null });
    expect(await desktopEnrollment(prisma, target, "user_computer_act")).toBeTruthy();
  });

  it.each(["approved", "intended"] as const)(
    "keeps a scoped %s observation off the ordinary claim path",
    async (status) => {
      const { scope } = await desktop(status);
      const claim = status === "approved" ? claimApprovedEffect : claimIntendedEffect;
      await expect(tenant(() => claim(prisma, scope.effectId))).rejects.toThrow(/invocation/);
      expect(
        await system.externalEffect.findUniqueOrThrow({
          where: { id: scope.effectId },
          select: { status: true, deviceInvocation: true },
        }),
      ).toEqual({ status, deviceInvocation: null });
    },
  );

  it("stages the same granted observation once, claims once, and preserves the legacy result", async () => {
    const { scope, stage, receive } = await desktop("intended");
    const attempts = await Promise.all([stage(), stage()]);
    const [id] = attempts.filter((result) => result !== null);
    expect(attempts.filter(Boolean)).toHaveLength(1);
    expect((await job(id!, "device.invocation-expire.v5"))?.task_identifier).toBe(
      "device.invocation-expire.v5",
    );
    expect(await receive(id!)).toBe(false);
    const other = { ...scope, request: { ...scope.request, query: "Different" } };
    expect(await claimDesktopInvocation(prisma, other, id!)).toBe(false);
    const claims = await Promise.all([
      claimDesktopInvocation(prisma, scope, id!),
      claimDesktopInvocation(prisma, scope, id!),
    ]);
    expect(claims.sort()).toEqual([false, true]);
    const summary = { app: "Test App", title: "Example", width: 12, height: 20 };
    expect(
      await completeDesktopInvocation(prisma, scope, id!, { ...summary, tree: "example" }),
    ).toBe(false);
    expect(await completeDesktopInvocation(prisma, other, id!, summary)).toBe(false);
    expect(await completeDesktopInvocation(prisma, scope, id!, summary)).toBe(false);
    expect(await receive(id!, { botId: "wrong-bot" })).toBe(false);
    expect(await receive(id!, { app: "other-app" })).toBe(false);
    expect((await Promise.all([receive(id!), receive(id!)])).sort()).toEqual([false, true]);
    expect(await completeDesktopInvocation(prisma, scope, id!, summary)).toBe(true);
    expect(await completeDesktopInvocation(prisma, scope, id!, summary)).toBe(false);
    const effect = await system.externalEffect.findUniqueOrThrow({ where: { id: scope.effectId } });
    expect(resolveDuplicateEffectGate(effect, "user_computer_observe")).toMatchObject({
      action: "return",
      result: summary,
    });
  });

  it("keeps scoped recovery queued after a worker completes its older expiry job", async () => {
    const { stage, deadline } = await desktop();
    const id = await stage();
    if (!id) throw new Error("Missing observation receipt");
    const oldTask = "device.invocation-expire.v2";
    const scopedTask = "device.invocation-expire.v5";
    await jobs.enqueue(deviceInvocationExpiryJob(id, new Date(0), oldTask));
    const release = deferred();
    const oldHandler = vi.fn(() => release.promise);
    const worker = new GraphileJobWorkerHost(pool, { workload: "maintenance", concurrency: 1 });
    try {
      await worker.start({ ...handlers, [oldTask]: oldHandler });
      await vi.waitFor(() => expect(oldHandler).toHaveBeenCalled(), { timeout: 5_000 });
      await handlers[scopedTask]({ invocationId: id });
      release.resolve();
      await vi.waitFor(async () => expect(await job(id)).toBeUndefined(), { timeout: 5_000 });
      expect(await job(id, scopedTask)).toMatchObject({
        task_identifier: scopedTask,
        run_at: deadline,
      });
    } finally {
      release.resolve();
      await worker.stop();
    }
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
      await claimDesktopInvocation(prisma, { ...scope, lease: { ...scope.lease, fence: 2 } }, id!),
    ).toBe(false);
    const disabled = await revoke();
    if (!disabled || disabled === "stale")
      throw new Error("Could not revoke observation in fixture");
    await grant(disabled.etag);
    expect(await claimDesktopInvocation(prisma, scope, id!)).toBe(false);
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
    expect(await refuseQueuedDesktopInvocation(prisma, scope, id!, result)).toBe(true);
    expect(await claimDesktopInvocation(prisma, scope, id!)).toBe(false);
    await handlers["device.invocation-expire.v2"]({ invocationId: id! });
    expect(await system.deviceInvocation.findUnique({ where: { id: id! } })).toMatchObject({
      phase: "expired",
    });
    expect(await system.externalEffect.findUnique({ where: { id: scope.effectId } })).toMatchObject(
      { status: "completed", result },
    );
  });

  it.each([
    ["observe", "sent"],
    ["act", "sent"],
    ["act", "received"],
    ["shell", "sent"],
    ["shell", "received"],
    ["shell", "already uncertain"],
  ] as const)("recovers a late %s (%s) without delivering it again", async (method, delivery) => {
    const received = delivery === "received";
    const setup = async () => {
      const { scope, target, proof, botId, receive } = await desktop();
      if (method === "observe") return { scope, receive };
      const action = method === "act" ? "user_computer_act" : "user_computer_shell";
      const saved = await manageDesktopGrant(
        prisma,
        target,
        proof,
        { method: "PUT", expected: '"initial"' },
        action,
      );
      if (!saved || saved === "stale") throw new Error("Missing desktop write grant");
      const request =
        method === "shell"
          ? { computerId: target.deviceId, command: "pwd", timeoutMs: 1000 }
          : {
              computerId: target.deviceId,
              app: "Test App",
              actions: [{ kind: "wait" as const, ms: 0 }],
            };
      const effect = await tenant(() =>
        prisma.externalEffect.create({
          data: {
            runId,
            spaceId,
            kind: desktopInvocationEffectKind(action),
            desktopActionGrantRevision: JSON.parse(saved.etag),
            request,
            status: "intended",
            idempotencyKey: randomUUID(),
          },
        }),
      );
      const card = await desktopApprovalCard(effect.id, proof.sessionId);
      expect(await card.answer()).toBe(true);
      await card.resume();
      return {
        scope: { ...scope, request, effectId: effect.id },
        receive: (invocationId: string) =>
          runAsSystem("record native desktop write receipt", () =>
            prisma.$transaction((tx) => {
              const grant = () => getDesktopGrant(tx, target, proof, action);
              const delivery = { invocationId, runId, botId };
              return request.actions
                ? consumeDesktopActDelivery(tx, target, grant, {
                    ...delivery,
                    app: request.app,
                    actions: request.actions,
                  })
                : consumeDesktopShellDelivery(tx, target, grant, {
                    ...delivery,
                    approvedShell: { command: request.command, timeoutMs: request.timeoutMs },
                  });
            }),
          ),
      };
    };
    const claimed = await setup();
    const queued = await setup();
    const jobName = "device.invocation-expire.v5";
    const deadline = new Date(Date.now() + 2_000);
    const stage = ({ scope }: typeof claimed) =>
      stageDesktopInvocation(prisma, scope, "approved", deadline);
    const [claimedId, queuedId] = await Promise.all([stage(claimed), stage(queued)]);
    expect(await claimDesktopInvocation(prisma, claimed.scope, claimedId!)).toBe(true);
    if (received) expect(await claimed.receive(claimedId!)).toBe(true);
    await expect(
      system.deviceInvocation.update({ where: { id: claimedId! }, data: { phase: "expired" } }),
    ).rejects.toThrow(/Invalid device invocation transition/);
    if (delivery === "already uncertain") {
      await tenant(() =>
        settleUncertainEffect(prisma, claimed.scope.effectId, "user_computer_shell"),
      );
    }
    await handlers[jobName]({ invocationId: queuedId! });
    expect((await job(queuedId!, jobName))?.run_at).toEqual(deadline);
    await waitForDeadline(deadline);
    expect(await claimed.receive(claimedId!)).toBe(false);
    expect(
      await completeDesktopInvocation(prisma, claimed.scope, claimedId!, {
        app: "Test App",
      }),
    ).toBe(false);
    for (const id of [claimedId, queuedId]) {
      await handlers[jobName]({ invocationId: id! });
    }
    expect(
      await system.externalEffect.findUnique({ where: { id: queued.scope.effectId } }),
    ).toMatchObject({
      status: "completed",
      result: { outcome: "not_started" },
    });
    const uncertain = method === "observe" || received || delivery === "already uncertain";
    expect(
      await system.externalEffect.findUnique({ where: { id: claimed.scope.effectId } }),
    ).toMatchObject(
      uncertain
        ? { status: "uncertain", result: { uncertain: true } }
        : { status: "completed", result: { outcome: "not_started" } },
    );
    expect(
      await system.deviceInvocation.findUniqueOrThrow({ where: { id: claimedId! } }),
    ).toMatchObject({
      phase: uncertain ? "uncertain" : "expired",
      desktopReceivedAt: received ? expect.any(Date) : null,
    });
    expect(await claimed.receive(claimedId!)).toBe(false);
    expect(await claimDesktopInvocation(prisma, claimed.scope, claimedId!)).toBe(false);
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
      await waitForDeadline(data.deadline);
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
