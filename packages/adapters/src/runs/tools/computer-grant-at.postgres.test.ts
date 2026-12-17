import { randomUUID } from "node:crypto";
import type { Prisma } from "@rakazo/db";
import { bootstrapUserSpace, createDb, runAsSystem, runAsTenant } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { UserDeviceGateway } from "../../computers/host/user-device-protocol.js";
import type { RunContext } from "../assembly/run-context.js";
import {
  reopenComputerApprovalBeforeGrant,
  screenApprovalId,
  USER_COMPUTER_OBSERVE_TOOL,
  USER_COMPUTER_SHELL_TOOL,
  userComputerGate,
} from "./run-tools-user-computer.js";

const databaseUrl = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;
const recordedAt = new Date("2026-01-01T00:00:00.000Z");
const cutoff = new Date("2026-06-01T00:00:00.000Z");
const currentAt = new Date("2026-06-02T00:00:00.000Z");
const staleGrantAt = new Date("2026-05-01T00:00:00.000Z");

describe.skipIf(!databaseUrl)("computer approval grant instant", () => {
  let db: ReturnType<typeof createDb>;
  let prisma: ReturnType<typeof createDb>["prisma"];
  let userId = "";
  let organizationId = "";
  let run: { id: string; spaceId: string; userId: string };
  let untouchedId = "";

  beforeAll(async () => {
    db = createDb(databaseUrl!);
    prisma = db.prisma;
    userId = randomUUID();
    await runAsSystem("computer grant fixture user", () =>
      prisma.user.create({
        data: { id: userId, name: "Grant owner", email: `${userId}@example.test` },
      }),
    );
    const { spaceId } = await runAsSystem("computer grant fixture space", () =>
      bootstrapUserSpace(prisma, { id: userId }),
    );
    organizationId = (
      await runAsSystem("computer grant fixture organization", () =>
        prisma.space.findUniqueOrThrow({
          where: { id: spaceId },
          select: { organizationId: true },
        }),
      )
    ).organizationId;
    run = await runAsSystem("computer grant fixture run", async () => {
      const bot = await prisma.bot.create({
        data: {
          spaceId,
          userId,
          name: "Grant",
          color: "ink",
          conversationMode: "private",
          thread: { create: { spaceId, userId } },
        },
        include: { thread: true },
      });
      const threadId = bot.thread!.id;
      const source = await prisma.message.create({
        data: {
          threadId,
          seq: 1,
          role: "user",
          authorUserId: userId,
          blocks: [{ kind: "text", text: "Look at the app" }],
        },
      });
      const task = await prisma.task.create({
        data: {
          spaceId,
          userId,
          botId: bot.id,
          threadId,
          prompt: "Use the computer",
          status: "running",
        },
      });
      return prisma.run.create({
        data: {
          spaceId,
          userId,
          botId: bot.id,
          threadId,
          taskId: task.id,
          status: "running",
          trigger: "user",
          sourceMessageId: source.id,
        },
        select: { id: true, spaceId: true, userId: true },
      });
    });
    untouchedId = await runAsSystem("computer approval never reopened", () =>
      record({
        kind: USER_COMPUTER_SHELL_TOOL,
        status: "completed",
        createdAt: recordedAt,
        request: { command: "uptime" },
      }),
    );
  });

  afterAll(async () => {
    if (!db) return;
    try {
      await runAsSystem("remove computer grant fixture", async () => {
        if (organizationId) await prisma.organization.delete({ where: { id: organizationId } });
        if (userId) await prisma.user.delete({ where: { id: userId } });
      });
    } finally {
      await prisma.$disconnect();
      await db.pool.end();
    }
  });

  function asOwner<T>(fn: () => Promise<T>): Promise<T> {
    return runAsTenant({ spaceId: run.spaceId, userId: run.userId }, fn);
  }

  function computer(since: Date, client: typeof prisma = prisma): RunContext {
    const gateway: UserDeviceGateway = {
      connected: async () => null,
      list: async () => [],
      pairedSince: async () => since,
      request: () => (async function* () {})(),
    };
    return {
      deps: { prisma: client, userDevices: gateway },
      run: { userId: run.userId, spaceId: run.spaceId, trigger: "user" },
    } as unknown as RunContext;
  }

  async function utcNow(client: Pick<typeof prisma, "$queryRaw">): Promise<Date> {
    const [row] = await client.$queryRaw<Array<{ utc: string }>>`
      SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS utc
    `;
    const utc = new Date(row?.utc ?? "");
    if (Number.isNaN(utc.getTime())) throw new Error(`unreadable database clock ${row?.utc}`);
    return utc;
  }

  function asNumber(value: unknown): number {
    if (typeof value === "number") return value;
    if (typeof value === "bigint") return Number(value);
    const parsed = Number(typeof value === "string" ? value : String(value));
    if (Number.isNaN(parsed)) throw new Error(`expected a number, received ${String(value)}`);
    return parsed;
  }

  function record(data: {
    kind: string;
    status: string;
    createdAt: Date;
    grantAt?: Date | null;
    request: Prisma.InputJsonValue;
    result?: Prisma.InputJsonValue;
  }): Promise<string> {
    return prisma.externalEffect
      .create({
        data: {
          spaceId: run.spaceId,
          runId: run.id,
          idempotencyKey: randomUUID(),
          ...data,
        },
        select: { id: true },
      })
      .then((row) => row.id);
  }

  function shellGate(since: Date) {
    return asOwner(() =>
      userComputerGate(
        computer(since),
        false,
        USER_COMPUTER_SHELL_TOOL,
        { command: "hostname" },
        "ask",
      ),
    );
  }

  it("allows a reopened shell approval only while its grant instant is past the cutoff", async () => {
    const id = await runAsSystem("approved shell from the previous grant", () =>
      record({
        kind: USER_COMPUTER_SHELL_TOOL,
        status: "approved",
        createdAt: recordedAt,
        request: { command: "hostname" },
      }),
    );
    const before = await asOwner(() =>
      prisma.externalEffect.findUniqueOrThrow({
        where: { id },
        select: { createdAt: true, grantAt: true, reviewModel: true },
      }),
    );
    expect(before.grantAt).toBeNull();
    expect(before.reviewModel).toBeNull();
    expect(await shellGate(cutoff)).toBe("ask");

    const reopened = await asOwner(() =>
      reopenComputerApprovalBeforeGrant(computer(cutoff), {
        name: USER_COMPUTER_SHELL_TOOL,
        plan: "ask",
        effect: { id, createdAt: before.createdAt, grantAt: before.grantAt },
        ask: async () => "asked",
        pause: () => "paused",
        renewLease: async () => true,
      }),
    );
    expect(reopened).toEqual({ result: "asked" });
    const stored = await asOwner(() =>
      prisma.externalEffect.findUniqueOrThrow({
        where: { id },
        select: { status: true, createdAt: true, grantAt: true, reviewModel: true },
      }),
    );
    expect(stored.status).toBe("intended");
    expect(stored.createdAt).toEqual(before.createdAt);
    expect(stored.reviewModel).toBeNull();
    if (stored.grantAt === null) throw new Error("paired reopen did not record a grant instant");
    expect(stored.grantAt.getTime()).toBeGreaterThan(cutoff.getTime());

    await asOwner(() =>
      prisma.externalEffect.update({ where: { id }, data: { status: "approved" } }),
    );
    expect(await shellGate(cutoff)).toBe("allow");
    const grantAt = stored.grantAt;
    expect(await shellGate(grantAt)).toBe("ask");
    expect(await shellGate(new Date(grantAt.getTime() + 1))).toBe("ask");
    await asOwner(() => prisma.externalEffect.delete({ where: { id } }));
  });

  it("leaves grantAt null when a computer approval was never reopened", async () => {
    const row = await asOwner(() =>
      prisma.externalEffect.findUniqueOrThrow({
        where: { id: untouchedId },
        select: { grantAt: true, createdAt: true },
      }),
    );
    expect(row.grantAt).toBeNull();
    expect(row.createdAt).toEqual(recordedAt);
    expect(await shellGate(cutoff)).toBe("ask");
  });

  it("returns the current Mac screen approval past a stale grant for the same app", async () => {
    const bundleId = "com.example.App";
    const deviceId = "mac";
    const screen = (createdAt: Date, grantAt: Date | null) =>
      runAsSystem("record a screen approval", () =>
        record({
          kind: USER_COMPUTER_OBSERVE_TOOL,
          status: "completed",
          createdAt,
          grantAt,
          request: { app: "App" },
          result: { bundleId, deviceId },
        }),
      );
    await screen(recordedAt, staleGrantAt);
    const current = await screen(currentAt, null);
    const onlyStale = "com.example.OnlyStale";
    await runAsSystem("record a stale screen approval with no current grant", () =>
      record({
        kind: USER_COMPUTER_OBSERVE_TOOL,
        status: "completed",
        createdAt: recordedAt,
        grantAt: staleGrantAt,
        request: { app: "Other" },
        result: { bundleId: onlyStale, deviceId },
      }),
    );
    const lookup = (app: string) =>
      asOwner(() => screenApprovalId(prisma, run, cutoff, { bundleId: app }, { deviceId }));
    expect(await lookup(bundleId)).toBe(current);
    expect(await lookup(onlyStale)).toBeUndefined();
  });

  it("counts an answered shell grant when the cutoff is ahead of the database clock", async () => {
    const id = await runAsSystem("shell approved before a future cutoff", () =>
      record({
        kind: USER_COMPUTER_SHELL_TOOL,
        status: "approved",
        createdAt: recordedAt,
        request: { command: "hostname" },
      }),
    );
    try {
      const before = await asOwner(() =>
        prisma.externalEffect.findUniqueOrThrow({
          where: { id },
          select: { createdAt: true, grantAt: true },
        }),
      );
      const dbUtc = await asOwner(() => utcNow(prisma));
      const ahead = new Date(Math.max(Date.now(), dbUtc.getTime()) + 60_000);
      const reopened = await asOwner(() =>
        reopenComputerApprovalBeforeGrant(computer(ahead), {
          name: USER_COMPUTER_SHELL_TOOL,
          plan: "ask",
          effect: { id, createdAt: before.createdAt, grantAt: before.grantAt },
          ask: async () => "asked",
          pause: () => "paused",
          renewLease: async () => true,
        }),
      );
      expect(reopened).toEqual({ result: "asked" });
      const stored = await asOwner(() =>
        prisma.externalEffect.findUniqueOrThrow({
          where: { id },
          select: { status: true, createdAt: true, grantAt: true },
        }),
      );
      expect(stored.status).toBe("intended");
      expect(stored.createdAt).toEqual(before.createdAt);
      if (stored.grantAt === null) throw new Error("paired reopen did not record a grant instant");
      expect(stored.grantAt.getTime()).toBeGreaterThan(ahead.getTime());
      expect(stored.grantAt.getTime() - ahead.getTime()).toBeLessThan(1_000);
      await asOwner(() =>
        prisma.externalEffect.update({ where: { id }, data: { status: "approved" } }),
      );
      expect(await shellGate(ahead)).toBe("allow");
      expect(await shellGate(stored.grantAt)).toBe("ask");
    } finally {
      await asOwner(() => prisma.externalEffect.deleteMany({ where: { id } }));
    }
  });

  it("asks again after a later grant when the worker clock was ahead of the database", async () => {
    const id = await runAsSystem("shell approved before the worker clock ran ahead", () =>
      record({
        kind: USER_COMPUTER_SHELL_TOOL,
        status: "approved",
        createdAt: recordedAt,
        request: { command: "hostname" },
      }),
    );
    try {
      const before = await asOwner(() =>
        prisma.externalEffect.findUniqueOrThrow({
          where: { id },
          select: { createdAt: true, grantAt: true },
        }),
      );
      expect(before.grantAt).toBeNull();
      const realNow = Date.now;
      const reopened = await asOwner(() =>
        prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SET LOCAL TIME ZONE 'Pacific/Auckland'`;
          const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + 60_000);
          try {
            return await reopenComputerApprovalBeforeGrant(computer(cutoff, tx as typeof prisma), {
              name: USER_COMPUTER_SHELL_TOOL,
              plan: "ask",
              effect: { id, createdAt: before.createdAt, grantAt: before.grantAt },
              ask: async () => "asked",
              pause: () => "paused",
              renewLease: async () => true,
            });
          } finally {
            clock.mockRestore();
          }
        }),
      );
      expect(reopened).toEqual({ result: "asked" });
      const stored = await asOwner(() =>
        prisma.externalEffect.findUniqueOrThrow({
          where: { id },
          select: { status: true, createdAt: true, grantAt: true },
        }),
      );
      expect(stored.status).toBe("intended");
      expect(stored.createdAt).toEqual(before.createdAt);
      if (stored.grantAt === null) throw new Error("paired reopen did not record a grant instant");
      const [row] = await asOwner(
        () =>
          prisma.$queryRaw<Array<{ skew: unknown; localSkew: unknown }>>`
          SELECT extract(epoch FROM ("grantAt" - (clock_timestamp() AT TIME ZONE 'UTC'))) AS skew,
                 extract(epoch FROM ("grantAt" - (clock_timestamp() AT TIME ZONE 'Pacific/Auckland'))) AS "localSkew"
          FROM "external_effects"
          WHERE id = ${id}
        `,
      );
      if (!row) throw new Error("reopened grant row is missing");
      const skewSeconds = asNumber(row.skew);
      const localSkewSeconds = asNumber(row.localSkew);
      const laterGrant = new Date((await asOwner(() => utcNow(prisma))).getTime() + 30_000);
      await asOwner(() =>
        prisma.externalEffect.update({ where: { id }, data: { status: "approved" } }),
      );
      const decision = await shellGate(laterGrant);
      expect(
        decision,
        `new grant should ask again; grantAt is ${skewSeconds.toFixed(3)}s from the database clock and ${localSkewSeconds.toFixed(3)}s from Auckland`,
      ).toBe("ask");
      expect(Math.abs(skewSeconds)).toBeLessThan(5);
      expect(Math.abs(localSkewSeconds)).toBeGreaterThan(60 * 60);
    } finally {
      await asOwner(() => prisma.externalEffect.deleteMany({ where: { id } }));
    }
  });

  it(
    "asks again after a re-grant when the approving worker clock was ahead of the database",
    async () => {
      const ids: string[] = [];
      const realNow = Date.now();
      vi.useFakeTimers({ toFake: ["Date"], now: realNow + 60_000 });
      try {
        const approved = async (kind: string, request: Prisma.InputJsonValue) => {
          const row = await prisma.externalEffect.create({
            data: {
              spaceId: run.spaceId,
              runId: run.id,
              kind,
              idempotencyKey: randomUUID(),
              status: "approved",
              request,
            },
            select: { id: true },
          });
          return row.id;
        };
        ids.push(
          await runAsSystem("shell approval from a worker clock 60s ahead", () =>
            approved(USER_COMPUTER_SHELL_TOOL, { command: "hostname" }),
          ),
        );
        ids.push(
          await runAsSystem("screen approval from a worker clock 60s ahead", () =>
            approved(USER_COMPUTER_OBSERVE_TOOL, { app: "App" }),
          ),
        );
      } finally {
        vi.useRealTimers();
      }
      const shellId = ids[0];
      if (!shellId) throw new Error("shell approval was not created");
      try {
        const stored = await asOwner(() =>
          prisma.externalEffect.findUniqueOrThrow({
            where: { id: shellId },
            select: { createdAt: true, grantAt: true },
          }),
        );
        expect(stored.grantAt).toBeNull();
        const dbUtc = await asOwner(() => utcNow(prisma));
        const cutoff = new Date(dbUtc.getTime() + 30_000);
        const [row] = await asOwner(
          () =>
            prisma.$queryRaw<Array<{ skew: unknown }>>`
            SELECT extract(
              epoch FROM ("createdAt" - (clock_timestamp() AT TIME ZONE 'UTC'))
            ) AS skew
            FROM "external_effects"
            WHERE id = ${shellId}
          `,
        );
        if (!row) throw new Error("approved shell row is missing");
        const skewSeconds = asNumber(row.skew);
        const decision = await shellGate(cutoff);
        expect(decision, `createdAt is ${skewSeconds.toFixed(3)}s from the database clock`).toBe(
          "ask",
        );
        expect(Math.abs(skewSeconds)).toBeLessThan(5);
        expect(stored.createdAt.getTime()).toBeLessThan(cutoff.getTime());
        expect(await asOwner(() => screenApprovalId(prisma, run, cutoff, "App"))).toBeUndefined();
        const reopened = await asOwner(() =>
          reopenComputerApprovalBeforeGrant(computer(cutoff), {
            name: USER_COMPUTER_SHELL_TOOL,
            plan: "ask",
            effect: { id: shellId, createdAt: stored.createdAt, grantAt: stored.grantAt },
            ask: async () => "asked",
            pause: () => "paused",
            renewLease: async () => true,
          }),
        );
        expect(reopened).toEqual({ result: "asked" });
      } finally {
        await asOwner(() => prisma.externalEffect.deleteMany({ where: { id: { in: ids } } }));
      }
    },
  );
});
