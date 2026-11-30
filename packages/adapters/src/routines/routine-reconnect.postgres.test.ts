import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { asSystem, createDb, provisionMessagingIdentity, runAsSystem } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { holdRoutineForApp, routineWaitsForApp } from "./routine-reconnect.js";

const url = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE === "1" && url ? describe : describe.skip;

describePostgres("holding a routine for an app sign-in (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let identity: { userId: string; spaceId: string; botId: string; threadId: string };
  const address = `routine-reconnect-${randomUUID()}@rakazo.test`;
  const app = { connectorId: "fake", slug: "gmail", name: "Gmail" };

  beforeAll(async () => {
    db = createDb(url!);
    system = asSystem(db.prisma);
    const { userId, spaceId, botId, threadId } = await runAsSystem(
      "routine reconnect fixture",
      () => provisionMessagingIdentity(db.prisma, { provider: "email", address }),
    );
    identity = { userId, spaceId, botId, threadId };
  });

  afterAll(async () => {
    if (identity) {
      await system.messagingIdentity.deleteMany({ where: { address } });
      await system.organization.deleteMany({ where: { id: identity.spaceId } });
      await system.user.deleteMany({ where: { id: identity.userId } });
    }
    if (db) {
      await db.prisma.$disconnect();
      await db.pool.end();
    }
  });

  function saveSignIn(data: Partial<Prisma.ConnectionUncheckedCreateInput> = {}) {
    return system.connection.create({
      data: {
        spaceId: identity.spaceId,
        userId: identity.userId,
        connectorId: "fake",
        provider: "GMAIL",
        displayName: "Gmail",
        status: "connected",
        providerRef: `ca_${randomUUID()}`,
        ...data,
      },
    });
  }

  async function fixture(signIn: Partial<Prisma.ConnectionUncheckedCreateInput> = {}) {
    await system.connection.deleteMany({
      where: {
        connectorId: "fake",
        OR: [{ userId: identity.userId }, { organizationId: identity.spaceId }],
      },
    });
    const routine = await system.routine.create({
      data: {
        ...identity,
        name: "Inbox digest",
        prompt: "fixture",
        crons: ["0 8 * * *"],
        active: true,
        nextRunAt: new Date(Date.now() + 60 * 60_000),
      },
    });
    const connection = await saveSignIn(signIn);
    const deps = {
      prisma: system,
      events: { notify: vi.fn(async () => undefined) },
      jobs: { enqueueIn: vi.fn(async () => undefined), cancel: vi.fn(async () => undefined) },
    } as unknown as Parameters<typeof holdRoutineForApp>[0];
    return { routine, connection, deps, run: { ...identity, routineId: routine.id } };
  }

  it("holds once for a saved sign-in whose provider differs only in case", async () => {
    const { routine, deps, run } = await fixture();
    await saveSignIn({ provider: "slack", displayName: "Slack" });
    const notifyOwner = vi.fn();
    Object.assign(deps, { messagingDelivery: { notifyOwner } });
    await Promise.all([holdRoutineForApp(deps, run, app), holdRoutineForApp(deps, run, app)]);
    await holdRoutineForApp(deps, run, { ...app, slug: "slack", name: "Slack" });
    expect(notifyOwner).toHaveBeenCalledTimes(1);
    const held = await system.routine.findUniqueOrThrow({ where: { id: routine.id } });
    expect(held.reconnectApp).toEqual({
      connectorId: "fake",
      provider: "gmail",
      since: expect.any(String),
    });
  });

  it.each([
    ["another member", { userId: "other" }, {}, {}],
    ["another Space", { spaceId: "other" }, {}, {}],
    ["an inactive routine", {}, { active: false }, {}],
    ["an event-only routine", {}, { nextRunAt: null }, {}],
    ["a one-time routine", {}, { crons: [" @once "] }, {}],
    ["a shared card beside a personal sign-in", {}, {}, { organizationConnectionId: "shared" }],
    ["an app the owner never used", {}, {}, { slug: "other" }],
  ])("never holds for %s", async (_label, target, change, card) => {
    const { routine, deps, run } = await fixture();
    const where = { id: routine.id };
    await system.routine.update({ where, data: change });
    const notifyOwner = vi.fn();
    Object.assign(deps, { messagingDelivery: { notifyOwner } });
    await holdRoutineForApp(deps, { ...run, ...target }, { ...app, ...card });
    expect((await system.routine.findUniqueOrThrow({ where })).reconnectApp).toBeNull();
    expect(notifyOwner).not.toHaveBeenCalled();
  });

  it("stays on hold while sync expires the sign-in, until it is reconnected and works", async () => {
    const { routine, connection, deps, run } = await fixture();
    const catalog = vi.fn(async () => [{ ...app, logo: null, connected: false, noAuth: false }]);
    const provider = { describe: () => ({ id: "fake" }), catalog };
    Object.assign(deps, { connectors: { managedProviders: () => [provider] } });
    await holdRoutineForApp(deps, run, app);
    const where = { id: routine.id };
    const held = await system.routine.findUniqueOrThrow({ where });
    for (const status of ["error", "revoked"]) {
      await system.connection.update({ where: { id: connection.id }, data: { status } });
      expect(await routineWaitsForApp(deps, held)).toBe(true);
    }
    expect((await system.routine.findUniqueOrThrow({ where })).reconnectApp).not.toBeNull();
    await system.connection.update({ where: { id: connection.id }, data: { status: "connected" } });
    catalog.mockResolvedValue([{ ...app, logo: null, connected: true, noAuth: false }]);
    expect(await routineWaitsForApp(deps, held)).toBe(false);
    expect((await system.routine.findUniqueOrThrow({ where })).reconnectApp).toBeNull();
  });

  it("keeps a newer hold for the same app when a stale check would clear the older one", async () => {
    const { routine, deps, run } = await fixture();
    const catalog = async () => [{ ...app, logo: null, connected: true, noAuth: false }];
    const provider = { describe: () => ({ id: "fake" }), catalog };
    Object.assign(deps, { connectors: { managedProviders: () => [provider] } });
    await holdRoutineForApp(deps, run, app);
    const where = { id: routine.id };
    const older = await system.routine.findUniqueOrThrow({ where });
    const newer = {
      connectorId: "fake",
      provider: "gmail",
      since: new Date(Date.now() + 1_000).toISOString(),
    };
    await system.routine.update({ where, data: { reconnectApp: newer } });
    expect(await routineWaitsForApp(deps, older)).toBe(true);
    expect((await system.routine.findUniqueOrThrow({ where })).reconnectApp).toEqual(newer);
  });

  it("stays on hold when the stored hold cannot be read", async () => {
    const { routine, deps, run } = await fixture();
    await holdRoutineForApp(deps, run, app);
    const where = { id: routine.id };
    await system.routine.update({ where, data: { reconnectApp: { connectorId: 1 } } });
    const stored = await system.routine.findUniqueOrThrow({ where });
    expect(await routineWaitsForApp(deps, stored)).toBe(true);
    expect((await system.routine.findUniqueOrThrow({ where })).reconnectApp).not.toBeNull();
  });

  it.each([
    [
      "a sign-in that failed after it worked",
      () => ({ status: "error", signedInAt: new Date() }),
      true,
    ],
    [
      "an organization's shared sign-in",
      () => ({ organizationId: identity.spaceId, spaceId: null, userId: null }),
      false,
    ],
    ["a sign-in that never connected", () => ({ status: "revoked" }), false],
  ])("holds for %s: %s", async (_case, signIn, holds) => {
    const { routine, deps, run } = await fixture(signIn());
    await holdRoutineForApp(deps, run, app);
    const read = await system.routine.findUniqueOrThrow({ where: { id: routine.id } });
    expect(read.reconnectApp !== null).toBe(holds);
  });

  it("does not hold for a sign-in the owner removed", async () => {
    const { routine, connection, deps, run } = await fixture();
    // What revokeConnection leaves behind: the row stays, marked revoked, with its sign-in time.
    await system.connection.update({
      where: { id: connection.id },
      data: { status: "revoked" },
    });
    expect(
      (await system.connection.findUniqueOrThrow({ where: { id: connection.id } })).signedInAt,
    ).toBeInstanceOf(Date);
    await holdRoutineForApp(deps, run, app);
    expect(
      (await system.routine.findUniqueOrThrow({ where: { id: routine.id } })).reconnectApp,
    ).toBe(null);
  });

  it.each([
    ["editing the instruction", {}, { prompt: "summarize my inbox" }, true],
    ["editing the change check", {}, { watch: { kind: "tool", tool: "gmail_list" } }, true],
    ["handing it to another owner", {}, { userId: `other-${randomUUID()}` }, true],
    ["switching it back on", { active: false }, { active: true }, true],
    ["renaming it", {}, { name: "Morning digest" }, false],
    ["moving its next run", {}, { nextRunAt: new Date(Date.now() + 2 * 60 * 60_000) }, false],
  ])("ends a hold on %s: %s", async (_case, before, change, clears) => {
    const { routine, deps, run } = await fixture();
    await holdRoutineForApp(deps, run, app);
    const where = { id: routine.id };
    await system.routine.update({ where, data: before });
    await system.routine.update({ where, data: change });
    const read = await system.routine.findUniqueOrThrow({ where });
    expect(read.reconnectApp === null).toBe(clears);
  });

  it("records when a sign-in first connects, whatever writes it", async () => {
    const { connection } = await fixture();
    expect(connection.signedInAt).toBeInstanceOf(Date);
    const pending = await saveSignIn({ provider: "slack", status: "pending" });
    expect(pending.signedInAt).toBeNull();
    const where = { id: pending.id };
    const connected = await system.connection.update({ where, data: { status: "connected" } });
    expect(connected.signedInAt).toBeInstanceOf(Date);
  });
});
