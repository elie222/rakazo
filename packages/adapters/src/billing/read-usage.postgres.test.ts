import { randomUUID } from "node:crypto";
import {
  asSystem,
  createDb,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { describe, expect, it } from "vitest";
import { readUsage } from "./read-usage.js";

const databaseUrl = process.env.DATABASE_URL;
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
      const task = await system.task.create({
        data: { ...scope, threadId: me.threadId, prompt: "Fixture", status: "completed" },
      });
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
            taskId: task.id,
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
            inputTokens: 100,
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
        runAsTenant(scope, () => readUsage(db.prisma, fleetRun, args));
      const result = await read({ days: 7 });
      if ("error" in result) throw new Error(result.error);
      expect(result.totals).toMatchObject({
        calls: 4,
        input_tokens: 400,
        output_tokens: 80,
        cost_usd: null,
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

      const helperUsage = await read({ days: 7, bot_id: helper.id });
      expect(helperUsage).toMatchObject({ totals: { calls: 1, cost_usd: 2 }, routines: [] });
      await expect(read({ days: 7, bot_id: stranger.botId })).resolves.toEqual({
        error: expect.stringContaining("No bot with id"),
      });
    } finally {
      await db.pool.end();
    }
  });
});
