import { onError } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import type { Actor } from "@rakazo/contracts";
import type * as Db from "@rakazo/db";
import type { PrismaClient } from "@rakazo/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";
import { handleRpcError } from "../rpc-errors.js";

const audit = vi.hoisted(() => vi.fn(async () => undefined));
const cancelPausedSpaceRuns = vi.hoisted(() => vi.fn(async () => 0));
const queueSteeringAfterResume = vi.hoisted(() => vi.fn(async () => 0));

vi.mock("@rakazo/db", async (original) => ({
  ...(await original<typeof Db>()),
  cancelPausedSpaceRuns,
  queueSteeringAfterResume,
  recordAuditEvent: audit,
}));

const actor = {
  spaceId: "space-current",
  userId: "user-1",
  email: "user@rakazo.test",
  isDeploymentOwner: false,
} satisfies Actor;

const pausedDate = new Date("2026-08-19T10:00:00.000Z");

type TargetMembership = { role: "owner" | "member" } | null;

function makeHandler(prisma: PrismaClient, events: Record<string, unknown>) {
  const deps = {
    prisma,
    events,
    env: {
      defaultProvider: "fake",
      defaultModel: "fake-model",
      webOrigin: "http://127.0.0.1:5173",
      screenProxySecret: "fake-test-secret",
      sandboxProvider: "fake",
    },
    dataDir: "/tmp/rakazo-space-pause-test",
  } as unknown as RouterDeps;
  return new RPCHandler(createRouter(deps), {
    clientInterceptors: [onError((error, { path }) => handleRpcError(error, path))],
  });
}

function pauseHarness({
  membership = { role: "owner" },
  targetPaused = false,
}: {
  membership?: TargetMembership;
  targetPaused?: boolean;
} = {}) {
  const target = { pausedAt: targetPaused ? (pausedDate as Date | null) : null };
  const current = { pausedAt: null as Date | null };
  const updateMany = vi.fn(async (args: { data: { pausedAt: Date | null } }) => {
    const wasPaused = target.pausedAt !== null;
    const willPause = args.data.pausedAt !== null;
    if (wasPaused === willPause) return { count: 0 };
    target.pausedAt = args.data.pausedAt;
    return { count: 1 };
  });
  const tx = {
    $queryRaw: vi.fn(async () => []),
    space: { updateMany },
  };
  const findUnique = vi.fn(async (args: { where: { id: string } }) => {
    if (args.where.id === actor.spaceId) return { pausedAt: current.pausedAt };
    if (args.where.id === "space-target") return { pausedAt: target.pausedAt };
    return null;
  });
  const findUniqueOrThrow = vi.fn(async (args: { where: { id: string } }) => {
    if (args.where.id !== "space-target") throw new Error("unexpected space");
    return { id: "space-target", name: "Target", pausedAt: target.pausedAt };
  });
  const spaceMemberFindUnique = vi.fn(
    async (args: {
      where: { spaceId_userId: { spaceId: string } };
      select?: { id?: true; role?: true };
    }) => {
      if (args.where.spaceId_userId.spaceId !== "space-target") return null;
      if (!membership) return null;
      return args.select?.role ? { role: membership.role } : { id: "member-target" };
    },
  );
  const prisma = {
    space: { findUnique, findUniqueOrThrow },
    $transaction: vi.fn(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx)),
    spaceMember: { findUnique: spaceMemberFindUnique },
  } as unknown as PrismaClient;
  const events = {
    publishRosterChange: vi.fn(async () => undefined),
    publishSpaceChange: vi.fn(async () => undefined),
    notify: vi.fn(async () => undefined),
  };
  return {
    handler: makeHandler(prisma, events),
    events,
    updateMany,
    findUnique,
    transaction: prisma.$transaction,
    target,
  };
}

/** A harness whose target is the actor's own paused Space. */
function ownPauseHarness() {
  const own = { pausedAt: pausedDate as Date | null };
  const updateMany = vi.fn(async (args: { data: { pausedAt: Date | null } }) => {
    const wasPaused = own.pausedAt !== null;
    const willPause = args.data.pausedAt !== null;
    if (wasPaused === willPause) return { count: 0 };
    own.pausedAt = args.data.pausedAt;
    return { count: 1 };
  });
  const tx = {
    $queryRaw: vi.fn(async () => []),
    space: { updateMany },
  };
  const prisma = {
    space: {
      findUnique: vi.fn(async () => ({ pausedAt: own.pausedAt })),
      findUniqueOrThrow: vi.fn(async () => ({
        id: actor.spaceId,
        name: "Current",
        pausedAt: own.pausedAt,
      })),
    },
    $transaction: vi.fn(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx)),
    spaceMember: {
      findUnique: vi.fn(async (args: { select?: { role?: true } }) =>
        args.select?.role ? { role: "owner" } : { id: "member-self" },
      ),
    },
  } as unknown as PrismaClient;
  const events = {
    publishRosterChange: vi.fn(async () => undefined),
    publishSpaceChange: vi.fn(async () => undefined),
    notify: vi.fn(async () => undefined),
  };
  return { handler: makeHandler(prisma, events), events, updateMany };
}

async function call(
  handler: ReturnType<typeof pauseHarness>["handler"],
  action: "pause" | "resume",
  spaceId = "space-target",
) {
  const { response } = await handler.handle(
    new Request(`http://127.0.0.1/rpc/spaces/${action}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ json: { spaceId } }),
    }),
    { prefix: "/rpc", context: { actor } },
  );
  if (!response) throw new Error("no response");
  return response;
}

beforeEach(() => {
  audit.mockClear();
  cancelPausedSpaceRuns.mockClear();
  queueSteeringAfterResume.mockClear();
});

describe("spaces.pause and spaces.resume", () => {
  it("lets the owner pause a Space, stopping runs and auditing it", async () => {
    const { handler, events, updateMany, target } = pauseHarness();

    const response = await call(handler, "pause");

    expect(response.status).toBe(200);
    const { pausedAt } = ((await response.json()) as { json: { pausedAt: string } }).json;
    expect(pausedAt).toBe(target.pausedAt?.toISOString());
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: "space-target", pausedAt: null },
      data: { pausedAt: expect.any(Date) },
    });
    expect(events.publishRosterChange).toHaveBeenCalledWith({ spaceIds: ["space-target"] });
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "space.paused",
        actor: { type: "user", id: actor.userId },
        spaceId: "space-target",
        target: { type: "space", id: "space-target", label: "Target" },
      }),
    );
    expect(cancelPausedSpaceRuns).toHaveBeenCalledWith(expect.anything(), events, "space-target");
    expect(queueSteeringAfterResume).not.toHaveBeenCalled();
    expect(events.publishSpaceChange).toHaveBeenCalledWith("space-target", "runs");
  });

  it("stops runs without auditing again when the Space is already paused", async () => {
    const { handler, events, target } = pauseHarness({ targetPaused: true });

    const response = await call(handler, "pause");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      json: { status: "paused", pausedAt: target.pausedAt?.toISOString() },
    });
    expect(audit).not.toHaveBeenCalled();
    expect(events.publishRosterChange).not.toHaveBeenCalled();
    expect(cancelPausedSpaceRuns).toHaveBeenCalled();
  });

  it("rejects a member who does not own the Space", async () => {
    const { handler, updateMany } = pauseHarness({ membership: { role: "member" } });

    const response = await call(handler, "pause");

    expect(response.status).toBe(403);
    expect(updateMany).not.toHaveBeenCalled();
    expect(cancelPausedSpaceRuns).not.toHaveBeenCalled();
  });

  it("rejects a caller who is not a member of the Space", async () => {
    const { handler, updateMany } = pauseHarness({ membership: null });

    const response = await call(handler, "pause");

    expect(response.status).toBe(404);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("lets the owner resume a paused Space and queues what waited", async () => {
    const { handler, events } = pauseHarness({ targetPaused: true });

    const response = await call(handler, "resume");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ json: { status: "active", pausedAt: null } });
    expect(queueSteeringAfterResume).toHaveBeenCalledWith(expect.anything(), "space-target");
    expect(cancelPausedSpaceRuns).not.toHaveBeenCalled();
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "space.resumed", spaceId: "space-target" }),
    );
    expect(events.publishRosterChange).toHaveBeenCalledWith({ spaceIds: ["space-target"] });
    expect(events.publishSpaceChange).toHaveBeenCalledWith("space-target", "runs");
  });

  it("resumes the actor's own paused Space through the paused-space guard", async () => {
    const { handler, updateMany, events } = ownPauseHarness();

    const response = await call(handler, "resume", actor.spaceId);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ json: { status: "active", pausedAt: null } });
    expect(queueSteeringAfterResume).toHaveBeenCalledWith(expect.anything(), actor.spaceId);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: actor.spaceId, pausedAt: { not: null } },
      data: { pausedAt: null },
    });
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "space.resumed",
        actor: { type: "user", id: actor.userId },
        spaceId: actor.spaceId,
      }),
    );
    expect(events.publishSpaceChange).toHaveBeenCalledWith(actor.spaceId, "runs");
  });
});
