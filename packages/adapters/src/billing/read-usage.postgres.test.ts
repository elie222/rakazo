import { randomUUID } from "node:crypto";
import {
  asSystem,
  createDb,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { describe, expect, it } from "vitest";
import { serializeModelSecret } from "../models/model-secret.js";
import { EncryptedSecretStore } from "../secrets/secrets.js";
import { PlanLimitsReader } from "./plan-limits.js";
import { readUsage } from "./read-usage.js";

const DAY = 86_400_000;

const databaseUrl = process.env.DATABASE_URL;
const secrets = new EncryptedSecretStore("test-only-encryption-key");
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

describePostgres("read_usage (PostgreSQL)", () => {
  it("reports a member's usage and routine runs in their Space, and nothing beyond it", async () => {
    const db = createDb(databaseUrl!);
    const system = asSystem(db.prisma);
    try {
      const provision = (name: string) =>
        runAsSystem("read usage fixture", () =>
          provisionMessagingIdentity(db.prisma, {
            provider: "email",
            address: `${name}-${randomUUID()}@example.test`,
          }),
        );
      const me = await provision("usage");
      const stranger = await provision("usage-other");
      const helper = await system.bot.create({
        data: { userId: me.userId, spaceId: me.spaceId, color: "ink", name: "Helper" },
      });
      const scope = { spaceId: me.spaceId, userId: me.userId, botId: me.botId };

      const digest = await system.routine.create({
        data: {
          ...scope,
          threadId: me.threadId,
          name: "Morning digest",
          prompt: "Summarize",
          crons: ["0 8 * * *"],
        },
      });
      const now = Date.now();
      const run = (status: string, seconds: number) =>
        system.run.create({
          data: {
            ...scope,
            threadId: me.threadId,
            prompt: "Fixture",
            trigger: "routine",
            routineId: digest.id,
            status,
            startedAt: new Date(now - 60_000),
            completedAt: new Date(now - 60_000 + seconds * 1_000),
          },
        });
      const failed = await run("failed", 90);
      await run("completed", 30);
      const usage = (data: {
        model: string;
        costUsd: number | null;
        botId?: string;
        runId?: string;
      }) =>
        system.usageRecord.create({
          data: {
            spaceId: me.spaceId,
            userId: me.userId,
            botId: data.botId ?? me.botId,
            runId: data.runId,
            provider: "example",
            model: data.model,
            inputTokens: data.model === "unpriced" ? null : 100,
            outputTokens: 20,
            totalTokens: 120,
            costUsd: data.costUsd,
          },
        });
      await usage({ model: "small", costUsd: 0.01, runId: failed.id });
      await usage({ model: "small", costUsd: 0.01 });
      await usage({ model: "large", costUsd: 0.5 });
      await usage({ model: "unpriced", costUsd: null });
      await usage({ model: "small", costUsd: 2, botId: helper.id });

      const fleetRun = { ...scope, groupId: null, threadId: me.threadId, runId: randomUUID() };
      // A run's tools work as its member.
      const read = (args: { days: number; bot_id?: string }) =>
        runAsTenant(scope, () => readUsage(db.prisma, secrets, fleetRun, args));
      const result = await read({ days: 7 });
      if ("error" in result) throw new Error(result.error);
      expect(result.totals).toMatchObject({
        calls: 4,
        input_tokens: 300,
        input_tokens_partial: true,
        output_tokens: 80,
        total_tokens: 480,
        cost_usd: expect.closeTo(0.52),
        cost_partial: true,
        unpriced_calls: 1,
      });
      expect(result.top_models_by_calls[0]).toMatchObject({ model: "small", calls: 2 });
      expect(result.top_models_by_cost.map(({ model }) => model)).toEqual([
        "large",
        "small",
        "unpriced",
      ]);
      expect(result.top_models_by_cost.at(-1)?.cost_usd).toBeNull();
      expect(result.top_bots_by_cost[0]).toMatchObject({ bot_id: helper.id, cost_usd: 2 });
      expect(result.daily.reduce((sum, day) => sum + day.calls, 0)).toBe(4);
      expect(result.routines).toEqual([
        {
          name: "Morning digest",
          runs: 2,
          failures: 1,
          slowest_run_seconds: 90,
          cost_usd: 0.01,
        },
      ]);
      expect(result.routines_complete).toBe(true);

      const helperUsage = await read({ days: 7, bot_id: helper.id });
      expect(helperUsage).toMatchObject({ totals: { calls: 1, cost_usd: 2 }, routines: [] });
      await expect(read({ days: 7, bot_id: stranger.botId })).resolves.toEqual({
        error: expect.stringContaining("No bot with id"),
      });

      // Past the cap the list says it is cut rather than passing for every routine.
      for (let index = 0; index < 20; index += 1) {
        const busy = await system.routine.create({
          data: {
            ...scope,
            threadId: me.threadId,
            name: `Busy ${index}`,
            prompt: "Fixture",
            crons: ["0 8 * * *"],
          },
        });
        await system.run.create({
          data: {
            ...scope,
            threadId: me.threadId,
            prompt: "Fixture",
            trigger: "routine",
            routineId: busy.id,
            status: "completed",
          },
        });
      }
      const capped = await read({ days: 7 });
      if ("error" in capped) throw new Error(capped.error);
      expect(capped.routines).toHaveLength(20);
      expect(capped.routines_complete).toBe(false);
    } finally {
      await db.pool.end();
    }
  });

  it("keeps every saved routine the window saw, spending only through helpers included", async () => {
    const db = createDb(databaseUrl!);
    const system = asSystem(db.prisma);
    try {
      const me = await runAsSystem("read usage fixture", () =>
        provisionMessagingIdentity(db.prisma, {
          provider: "email",
          address: `usage-routines-${randomUUID()}@example.test`,
        }),
      );
      const scope = { spaceId: me.spaceId, userId: me.userId, botId: me.botId };
      const routine = (name: string) =>
        system.routine.create({
          data: { ...scope, threadId: me.threadId, name, prompt: "Fixture", crons: ["0 8 * * *"] },
        });
      const run = (data: {
        routineId?: string;
        status?: string;
        createdAt?: Date;
        startedAt?: Date;
        completedAt?: Date;
        delegatedFromRunId?: string;
        trigger?: string;
      }) =>
        system.run.create({
          data: {
            ...scope,
            threadId: me.threadId,
            prompt: "Fixture",
            trigger: "routine",
            status: "completed",
            ...data,
          },
        });
      const read = (days: number) =>
        runAsTenant(scope, () =>
          readUsage(
            db.prisma,
            secrets,
            { ...scope, groupId: null, threadId: me.threadId, runId: randomUUID() },
            { days },
          ),
        );
      // The breakdown starts the 7-day window at the member's midnight six days back (UTC here).
      const windowStart =
        Date.parse(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`) - 6 * DAY;

      // A deleted routine, like a daily check-in, leaves runs with no routine and is not listed.
      const gone = await routine("Gone");
      await run({ routineId: gone.id, status: "failed" });
      await system.routine.delete({ where: { id: gone.id } });
      const delegator = await routine("Delegator");
      const old = await run({
        routineId: delegator.id,
        createdAt: new Date(Date.now() - 10 * DAY),
      });
      const helperRun = await run({ trigger: "bot_message", delegatedFromRunId: old.id });
      await system.usageRecord.create({
        data: {
          spaceId: me.spaceId,
          userId: me.userId,
          botId: me.botId,
          runId: helperRun.id,
          provider: "example",
          model: "small",
          inputTokens: 10,
          outputTokens: 1,
          totalTokens: 11,
          costUsd: 0.3,
        },
      });
      const late = await routine("Late night");
      await run({
        routineId: late.id,
        status: "failed",
        createdAt: new Date(windowStart - 60_000),
      });

      const unpriced = await routine("Unpriced");
      const unpricedRun = await run({ routineId: unpriced.id });
      await system.usageRecord.create({
        data: {
          spaceId: me.spaceId,
          userId: me.userId,
          botId: me.botId,
          runId: unpricedRun.id,
          provider: "example",
          model: "small",
          inputTokens: 10,
          outputTokens: 1,
          totalTokens: 11,
          costUsd: null,
        },
      });
      // The stuck-work expiry cancels a run left waiting about a day.
      const stalled = await routine("Stalled");
      const startedAt = new Date(Date.now() - 2 * DAY);
      const ended = (seconds: number) => new Date(startedAt.getTime() + seconds * 1_000);
      await run({ routineId: stalled.id, startedAt, completedAt: ended(30) });
      await run({
        routineId: stalled.id,
        status: "cancelled",
        startedAt,
        completedAt: ended(86_400),
      });

      const first = await read(7);
      if ("error" in first) throw new Error(first.error);
      expect(first.routines).toEqual([
        { name: "Stalled", runs: 2, failures: 1, slowest_run_seconds: 30, cost_usd: 0 },
        { name: "Unpriced", runs: 1, failures: 0, slowest_run_seconds: null, cost_usd: null },
        { name: "Delegator", runs: 0, failures: 0, slowest_run_seconds: null, cost_usd: 0.3 },
      ]);
      expect(first.routines_complete).toBe(true);
    } finally {
      await db.pool.end();
    }
  });

  it("reports the member's own subscription allowance, and usage alone when it cannot be read", async () => {
    const db = createDb(databaseUrl!);
    const system = asSystem(db.prisma);
    try {
      const seed = async (access: string) => {
        const who = await runAsSystem("read usage fixture", () =>
          provisionMessagingIdentity(db.prisma, {
            provider: "email",
            address: `plan-${randomUUID()}@example.test`,
          }),
        );
        const stored = await secrets.put(
          serializeModelSecret({
            kind: "oauth",
            credential: {
              type: "oauth",
              access,
              refresh: `refresh-${access}`,
              expires: Date.now() + 3_600_000,
            },
          }),
          {
            operationId: "test",
            traceId: "test",
            spaceId: who.spaceId,
            userId: who.userId,
            signal: new AbortController().signal,
          },
        );
        await system.secret.create({
          data: { id: stored.id, userId: who.userId, kind: "model", ciphertext: stored.ciphertext },
        });
        await system.userModelCredential.create({
          data: {
            userId: who.userId,
            provider: "anthropic",
            label: "owner@example.test",
            secretId: stored.id,
          },
        });
        return who;
      };
      const me = await seed("mine");
      const other = await seed("other");
      const nobody = await runAsSystem("read usage fixture", () =>
        provisionMessagingIdentity(db.prisma, {
          provider: "email",
          address: `plan-none-${randomUUID()}@example.test`,
        }),
      );
      const read = async (
        scope: { userId: string; spaceId: string; botId: string; threadId: string },
        fetchImpl: (init?: RequestInit) => Promise<Response>,
      ) => {
        const run = { ...scope, groupId: null, runId: randomUUID() };
        const result = await runAsTenant(scope, () =>
          readUsage(
            db.prisma,
            secrets,
            run,
            { days: 7 },
            new PlanLimitsReader(((_url: unknown, init?: RequestInit) =>
              fetchImpl(init)) as typeof fetch),
          ),
        );
        if ("error" in result) throw new Error(result.error);
        return result;
      };
      const signIns: unknown[] = [];
      const answer = async (init?: RequestInit) => {
        signIns.push(new Headers(init?.headers).get("authorization"));
        return Response.json({
          five_hour: { utilization: 42, resets_at: "2026-11-10T15:00:00Z" },
          seven_day: { utilization: 12.5, resets_at: "2026-11-14T00:00:00Z" },
        });
      };

      const result = await read(me, answer);
      expect(result.plan_limits).toEqual([
        {
          plan: "Claude",
          current: true,
          read_at: expect.any(String),
          windows: [
            { period: "session", used_percent: 42, resets_at: "2026-11-10T15:00:00.000Z" },
            { period: "week", used_percent: 12.5, resets_at: "2026-11-14T00:00:00.000Z" },
          ],
        },
      ]);
      expect(signIns).toEqual(["Bearer mine"]);
      expect(JSON.stringify(result)).not.toMatch(/mine|owner@example/);

      await read(other, answer);
      expect(signIns).toEqual(["Bearer mine", "Bearer other"]);
      expect((await read(nobody, answer)).plan_limits).toBe("unavailable");

      const failed = await read(me, async () => new Response("Bearer mine", { status: 500 }));
      expect(failed.plan_limits).toBe("unavailable");
      expect(failed.totals).toEqual(result.totals);
      expect(JSON.stringify(failed)).not.toContain("mine");
    } finally {
      await db.pool.end();
    }
  });
});
