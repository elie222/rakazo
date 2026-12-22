import { routineWakeupJob, SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import { MISSING_MODEL_RUN_ERROR, ONCE_ROUTINE_CRON } from "@rakazo/core";
import { Prisma } from "@rakazo/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { McpEventRequestError } from "../mcp/events/event-client.js";
import {
  ROUTINE_CHAT_TRIGGER_NOTE,
  ROUTINE_WEBHOOK_SETUP_NOTE,
} from "../routines/routine-triggers.prompt.js";
import {
  cancelScheduleFromTool,
  changeUserTimezone,
  commandWatchFromTool,
  compactScheduleInput,
  createScheduleFromTool,
  filterBuiltinToolsForRun,
  filterBuiltinToolsForThread,
  listSchedulesFromTool,
  MAX_ACTIVE_ROUTINES_PER_BOT,
  resolveScheduleTiming,
  SCHEDULE_TOOL_NAMES,
  scheduleCreateError,
  scheduleCreateFields,
  updateScheduleFromTool,
} from "./schedule-tools.js";

// Cleanup of an unheld key is covered against PostgreSQL in webhook-key.postgres.test.ts.
vi.mock("../secrets/secret-persistence.js", () => ({
  persistPreparedSecret: (
    _prisma: unknown,
    _store: unknown,
    _written: unknown,
    commit: () => unknown,
  ) => commit(),
}));

const noRoutines = async () => [];
const impossibleOffsetDates = ["2030-02-30T10:00Z", "2030-04-31T10:00+05:30"];

/**
 * A prisma fake whose account zone answers the share lock a creation takes inside its
 * insert transaction. `timezone` is the saved account zone, or null for none.
 */
function accountZonePrisma(prisma: Record<string, unknown>, timezone: string | null) {
  const client = {
    ...prisma,
    $transaction: async (run: (client: unknown) => Promise<unknown>) => run(client),
    $queryRaw: async (strings: TemplateStringsArray) =>
      strings.join("?").includes("FOR SHARE") ? [{ timezone }] : [],
  };
  return client;
}

describe("resolveScheduleTiming", () => {
  beforeEach(() => vi.useFakeTimers({ now: new Date("2026-10-20T00:11:59.999Z") }));
  afterEach(() => vi.useRealTimers());

  it("rejects repeating intervals under one minute", () => {
    expect(resolveScheduleTiming({ every: 2, unit: "seconds" })).toEqual({
      ok: false,
      error: "minimum interval is 1 minute",
    });
  });

  it.each([
    [90, "minutes", /1 hours? or every 2 hours/],
    [120, "minutes", /exactly 2 hours: use every 2, unit "hours"/],
    [1440, "minutes", /exactly 1 day: use every 1, unit "days"/],
    [25, "hours", /1 days? or every 2 days/],
    [48, "hours", /exactly 2 days: use every 2, unit "days"/],
    [40, "days", /use cron/],
    [756, "hours", /nearest is every 31 days \(/],
    [1000, "hours", /use cron/],
    [57600, "minutes", /use cron/],
  ])("rejects every %i %s with the intervals that work", (every, unit, hint) => {
    const result = resolveScheduleTiming({ every, unit });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain(`every ${every} ${unit} is out of range`);
    expect(result.error).toMatch(hint);
  });

  it.each([
    [1000, "hours"],
    [57600, "minutes"],
  ])("never suggests more than 31 days for every %i %s", (every, unit) => {
    const result = resolveScheduleTiming({ every, unit });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).not.toMatch(/unit "days"/);
  });

  it.each([
    [7, "minutes", "*/7 * * * *"],
    [60, "minutes", "*/60 * * * *"],
    [24, "hours", "0 */24 * * *"],
    [31, "days", "0 0 */31 * *"],
  ])("still accepts every %i %s", (every, unit, cron) => {
    const result = resolveScheduleTiming({ every, unit });
    expect(result.ok && result.cron).toBe(cron);
  });

  it("accepts every 1 minute", () => {
    const result = resolveScheduleTiming({ every: 1, unit: "minutes" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.cron).toBe("*/1 * * * *");
    expect(result.oneShot).toBe(false);
    expect(result.nextRunAt.getTime()).toBeGreaterThan(Date.now());
  });

  it("accepts cron every minute", () => {
    const result = resolveScheduleTiming({ cron: "*/1 * * * *" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.cron).toBe("*/1 * * * *");
    expect(result.oneShot).toBe(false);
  });

  it("creates one-shot schedules with @once cron", () => {
    const result = resolveScheduleTiming({ delayMinutes: 10 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.cron).toBe(ONCE_ROUTINE_CRON);
    expect(result.oneShot).toBe(true);
    expect(result.nextRunAt.getTime()).toBeGreaterThan(Date.now() + 9 * 60_000);
  });

  it("allows sub-minute one-shot delays via delaySeconds", () => {
    const result = resolveScheduleTiming({ delaySeconds: 30 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.cron).toBe(ONCE_ROUTINE_CRON);
    expect(result.nextRunAt.getTime()).toBeGreaterThan(Date.now());
    expect(result.nextRunAt.getTime()).toBeLessThanOrEqual(Date.now() + 31_000);
  });

  it("rejects one-shot delays too far out to be a date", () => {
    expect(resolveScheduleTiming({ delayMinutes: 1e15 })).toEqual({
      ok: false,
      error: "The delay is too far in the future.",
    });
    expect(resolveScheduleTiming({ delaySeconds: 1e14 })).toEqual({
      ok: false,
      error: "The delay is too far in the future.",
    });
  });

  it("rejects one-shot schedules in the past", () => {
    expect(resolveScheduleTiming({ runAt: new Date(Date.now() - 60_000).toISOString() })).toEqual({
      ok: false,
      error:
        "One-shot schedules must run in the future. It is now Tuesday, 2026-10-20 00:11 (UTC+00:00) in UTC.",
    });
  });

  it("reads a runAt without an offset in the routine's timezone", () => {
    const at = (runAt: string, timezone: string) => {
      const result = resolveScheduleTiming({ runAt }, timezone);
      return result.ok ? result.nextRunAt.toISOString() : result.error;
    };
    expect(at("2026-11-02T10:00", "Europe/Berlin")).toBe("2026-11-02T09:00:00.000Z");
    expect(at("2026-11-02T10:00", "America/New_York")).toBe("2026-11-02T15:00:00.000Z");
    expect(at("2026-11-02T10:00:00Z", "America/New_York")).toBe("2026-11-02T10:00:00.000Z");
    expect(at("2026-02-30T10:00", "UTC")).toBe("runAt must be a valid ISO datetime.");
    // 00:30 in Berlin on the 20th already passed (it is 02:11 there).
    expect(at("2026-10-20T00:30", "Europe/Berlin")).toMatch(/^One-shot schedules must run/);
  });

  it.each(impossibleOffsetDates)(
    "rejects impossible offset dates in schedule timing: %s",
    (date) => {
      expect.soft(resolveScheduleTiming({ runAt: date })).toEqual({
        ok: false,
        error: "runAt must be a valid ISO datetime.",
      });
      expect.soft(resolveScheduleTiming({ cron: "0 9 * * *", startAt: date })).toEqual({
        ok: false,
        error: "startAt must be an ISO date or datetime.",
      });
    },
  );

  it("starts a repeat at the first occurrence at or after startAt", () => {
    const first = (input: Record<string, unknown>, timezone: string) => {
      const result = resolveScheduleTiming(input, timezone);
      return result.ok ? result.nextRunAt.toISOString() : result.error;
    };
    // Weekly on Monday at 10:00 in Berlin: without startAt the first run is this coming Monday.
    expect(first({ cron: "0 10 * * 1" }, "Europe/Berlin")).toBe("2026-10-26T09:00:00.000Z");
    expect(first({ cron: "0 10 * * 1", startAt: "2026-11-02" }, "Europe/Berlin")).toBe(
      "2026-11-02T09:00:00.000Z",
    );
    // A startAt that is itself an occurrence is the first run.
    expect(first({ cron: "0 10 * * 1", startAt: "2026-11-02T10:00" }, "Europe/Berlin")).toBe(
      "2026-11-02T09:00:00.000Z",
    );
    expect(first({ cron: "0 10 * * 1", startAt: "2026-11-02T09:00:00Z" }, "Europe/Berlin")).toBe(
      "2026-11-02T09:00:00.000Z",
    );
    expect(first({ cron: "0 10 * * 1", startAt: "2026-11-02T10:00:00.5" }, "Europe/Berlin")).toBe(
      "2026-11-09T09:00:00.000Z",
    );
    // Across New York's fall-back change: 09:00 is EDT on the 31st and EST on 1 November.
    expect(first({ cron: "0 9 * * *", startAt: "2026-10-31" }, "America/New_York")).toBe(
      "2026-10-31T13:00:00.000Z",
    );
    expect(first({ cron: "0 9 * * *", startAt: "2026-11-01" }, "America/New_York")).toBe(
      "2026-11-01T14:00:00.000Z",
    );
    expect(first({ every: 6, unit: "hours", startAt: "2026-11-02T07:00" }, "UTC")).toBe(
      "2026-11-02T12:00:00.000Z",
    );
  });

  it("rejects a startAt that is past, invalid, or on a one-shot", () => {
    expect(resolveScheduleTiming({ cron: "0 9 * * *", startAt: "2026-10-19" })).toEqual({
      ok: false,
      error:
        "startAt is in the past; omit it to start now. It is now Tuesday, 2026-10-20 00:11 (UTC+00:00) in UTC.",
    });
    expect(resolveScheduleTiming({ cron: "0 9 * * *", startAt: "next week" })).toEqual({
      ok: false,
      error: "startAt must be an ISO date or datetime.",
    });
    expect(resolveScheduleTiming({ runAt: "2026-11-02T10:00", startAt: "2026-11-02" })).toEqual({
      ok: false,
      error: "startAt is only for repeating schedules.",
    });
  });

  it("rejects fractional repeat intervals", () => {
    expect(resolveScheduleTiming({ every: 1.5, unit: "minutes" })).toEqual({
      ok: false,
      error: "every must be a positive whole number.",
    });
  });

  it("rejects malformed cron expressions", () => {
    expect(resolveScheduleTiming({ cron: "*/5 *" })).toEqual({
      ok: false,
      error: "cron must be a 5-field cron expression.",
    });
    expect(resolveScheduleTiming({ cron: "foo * * * *" })).toEqual({
      ok: false,
      error: "cron must be a valid 5-field cron expression.",
    });
  });

  it("rejects mixing repeat and one-shot fields", () => {
    expect(resolveScheduleTiming({ cron: "0 9 * * *", delayMinutes: 5 })).toEqual({
      ok: false,
      error: "Provide either a repeating schedule or a one-shot time, not both.",
    });
  });

  it("rejects two repeating timing methods", () => {
    expect(resolveScheduleTiming({ cron: "0 9 * * *", every: 1, unit: "hours" })).toEqual({
      ok: false,
      error: "Provide exactly one timing method: cron, or every and unit, not both.",
    });
  });

  it("ignores null and empty optional fields from model serializers", () => {
    const repeating = resolveScheduleTiming({
      cron: "0 9 * * *",
      every: null,
      unit: "",
      delayMinutes: null,
      runAt: "",
    });
    expect(repeating.ok).toBe(true);
    if (!repeating.ok) return;
    expect(repeating.oneShot).toBe(false);

    const oneShot = resolveScheduleTiming({
      cron: null,
      every: null,
      unit: "",
      delayMinutes: 10,
      delaySeconds: null,
    });
    expect(oneShot.ok).toBe(true);
    if (!oneShot.ok) return;
    expect(oneShot.oneShot).toBe(true);
  });

  it("keeps zero values for normal validation instead of treating them as absent", () => {
    expect(resolveScheduleTiming({ every: 0, unit: "minutes" })).toEqual({
      ok: false,
      error: "every must be a positive whole number.",
    });
    expect(compactScheduleInput({ every: 0, unit: "minutes", cron: null, runAt: "" })).toEqual({
      every: 0,
      unit: "minutes",
    });
  });
});

describe("filterBuiltinToolsForThread", () => {
  const tools = [
    { name: "handoff_to_bot" },
    { name: "message_bot" },
    { name: "schedule_create" },
    { name: "schedule_list" },
    { name: "schedule_cancel" },
    { name: "remember" },
  ];

  it("keeps handoff and schedule tools in groups", () => {
    expect(filterBuiltinToolsForThread(tools, "group-1").map((tool) => tool.name)).toEqual([
      "handoff_to_bot",
      "schedule_create",
      "schedule_list",
      "schedule_cancel",
      "remember",
    ]);
    expect(filterBuiltinToolsForThread(tools, null).map((tool) => tool.name)).toEqual([
      "handoff_to_bot",
      "message_bot",
      "schedule_create",
      "schedule_list",
      "schedule_cancel",
      "remember",
    ]);
  });

  it("allows schedule creation in routine runs but hides schedule updates", () => {
    expect(filterBuiltinToolsForRun(tools, "routine").map((tool) => tool.name)).toEqual([
      "handoff_to_bot",
      "message_bot",
      "schedule_create",
      "schedule_list",
      "schedule_cancel",
      "remember",
    ]);
    const withUpdate = [...tools, { name: "schedule_update" }];
    expect(filterBuiltinToolsForRun(withUpdate, "routine").map((tool) => tool.name)).not.toContain(
      "schedule_update",
    );
    expect(filterBuiltinToolsForRun(withUpdate, "user").map((tool) => tool.name)).toEqual(
      withUpdate.map((tool) => tool.name),
    );
  });

  it("composes thread then run filters without dropping group schedule tools", () => {
    const groupTools = filterBuiltinToolsForRun(
      filterBuiltinToolsForThread(tools, "group-1"),
      "routine",
    ).map((tool) => tool.name);
    expect(groupTools).toEqual([
      "handoff_to_bot",
      "schedule_create",
      "schedule_list",
      "schedule_cancel",
      "remember",
    ]);
    expect(
      filterBuiltinToolsForRun(filterBuiltinToolsForThread(tools, "group-1"), "user").map(
        (tool) => tool.name,
      ),
    ).toContain("schedule_create");
  });

  it("covers every schedule tool name", () => {
    for (const name of SCHEDULE_TOOL_NAMES) {
      expect(filterBuiltinToolsForThread([{ name }, { name: "remember" }], "group-1")).toEqual([
        { name },
        { name: "remember" },
      ]);
    }
  });
});

describe("schedule tool persistence", () => {
  const noTimezone = { findUnique: vi.fn(async () => null) };
  it.each(impossibleOffsetDates)("does not persist an impossible offset date: %s", async (date) => {
    const create = vi.fn(async (args: { data: Record<string, unknown> }) => ({
      id: "routine-1",
      ...args.data,
    }));
    const enqueue = vi.fn(async () => undefined);
    const append = vi.fn(async () => undefined);
    const deps = {
      prisma: { routine: { create, findMany: noRoutines } },
      events: { append },
      jobs: { enqueue },
    } as unknown as Parameters<typeof createScheduleFromTool>[0];

    for (const [schedule, error] of [
      [{ runAt: date }, "runAt must be a valid ISO datetime."],
      [{ cron: "0 9 * * *", startAt: date }, "startAt must be an ISO date or datetime."],
    ] as const) {
      expect
        .soft(
          await createScheduleFromTool(deps, {
            spaceId: "ws-1",
            botId: "bot-1",
            userId: "user-1",
            threadId: "thread-1",
            name: "Daily",
            prompt: "Check",
            timezone: "UTC",
            schedule,
          }),
        )
        .toEqual({ error });
    }
    expect(create).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
  });

  it.each([{ cron: "0 9 * * *" }, { watch: { kind: "files", paths: ["inbox"] } }])(
    "rejects an invalid timezone before persisting %j",
    async (schedule) => {
      const create = vi.fn(async (args: { data: Record<string, unknown> }) => ({
        id: "routine-1",
        ...args.data,
      }));
      const enqueue = vi.fn(async () => undefined);
      const deps = {
        prisma: {
          routine: { create, findMany: noRoutines },
          bot: { findFirst: vi.fn(async () => ({ computer: null })) },
        },
        events: { append: vi.fn() },
        jobs: { enqueue },
      } as unknown as Parameters<typeof createScheduleFromTool>[0];
      const result = await createScheduleFromTool(deps, {
        spaceId: "ws-1",
        botId: "bot-1",
        userId: "user-1",
        threadId: "thread-1",
        name: "Daily",
        prompt: "Check",
        timezone: "Mars/Olympus_Mons",
        schedule,
      });
      expect(result).toEqual({ error: "Unknown timezone" });
      expect(create).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
    },
  );
  it("refuses a name already active in the thread, not one in another thread", async () => {
    const findMany = vi.fn(async () => [
      { id: "routine-1", name: "Morning joke", threadId: "thread-1", memberUserId: null },
      { id: "routine-2", name: "Evening joke", threadId: "thread-2", memberUserId: null },
    ]);
    const create = vi.fn(async (args: { data: Record<string, unknown> }) => ({
      id: "routine-3",
      ...args.data,
    }));
    const deps = {
      prisma: accountZonePrisma({ routine: { create, findMany } }, null),
      events: { append: vi.fn() },
      jobs: { enqueue: vi.fn() },
    } as unknown as Parameters<typeof createScheduleFromTool>[0];

    const result = await createScheduleFromTool(deps, {
      spaceId: "ws-1",
      botId: "bot-1",
      userId: "user-1",
      threadId: "thread-1",
      name: " morning joke ",
      prompt: "Tell a joke",
      schedule: { every: 1, unit: "minutes" },
    });

    expect(result).toEqual({
      error:
        'An active routine named "Morning joke" (routine-1) is already scheduled. Do not create it again; update or cancel it to change it.',
    });
    expect(findMany).toHaveBeenCalledWith({
      where: { spaceId: "ws-1", botId: "bot-1", active: true },
      select: { id: true, name: true, threadId: true, memberUserId: true },
    });
    expect(create).not.toHaveBeenCalled();

    const other = await createScheduleFromTool(deps, {
      spaceId: "ws-1",
      botId: "bot-1",
      userId: "user-1",
      threadId: "thread-1",
      name: "Evening joke",
      prompt: "Tell a joke",
      schedule: { every: 1, unit: "minutes" },
    });
    expect(other).toMatchObject({ ok: true, routineId: "routine-3" });
  });

  it.each([{ cron: "0 9 * * *" }, { watch: { kind: "command", command: "ls inbox" } }])(
    "refuses a private member's active routine name before approval and creation for %j",
    async (timing) => {
      const create = vi.fn();
      const deps = {
        prisma: {
          routine: {
            create,
            findMany: async () => [
              { id: "routine-1", name: "Digest", threadId: null, memberUserId: "alice" },
            ],
          },
        },
      } as unknown as Parameters<typeof createScheduleFromTool>[0];
      const input = {
        spaceId: "space-1",
        botId: "bot-1",
        userId: "owner",
        threadId: "alice-thread",
        memberUserId: "alice",
        ...scheduleCreateFields({ name: "digest", prompt: "Summarize", ...timing }),
      };
      const error = await scheduleCreateError(deps, input);
      expect(error).toContain('An active routine named "Digest" (routine-1)');
      expect(await createScheduleFromTool(deps, input)).toEqual({ error });
      expect(create).not.toHaveBeenCalled();
    },
  );

  it.each(["bob", null])(
    "does not reserve a private routine name outside its member scope (%s)",
    async (memberUserId) => {
      const deps = {
        prisma: {
          routine: {
            create: async ({ data }: { data: Record<string, unknown> }) => ({
              id: "routine-2",
              ...data,
            }),
            findMany: async () => [
              { id: "routine-1", name: "Digest", threadId: null, memberUserId: "alice" },
            ],
          },
        },
        events: { append: vi.fn() },
        jobs: { enqueue: vi.fn() },
      } as unknown as Parameters<typeof createScheduleFromTool>[0];
      const input = {
        spaceId: "space-1",
        botId: "bot-1",
        userId: "owner",
        threadId: memberUserId ? "bob-thread" : "shared-thread",
        memberUserId,
        ...scheduleCreateFields({
          name: "Digest",
          prompt: "Summarize",
          cron: "0 9 * * *",
          timezone: "UTC",
        }),
      };
      expect(await scheduleCreateError(deps, input)).toBeUndefined();
      expect(await createScheduleFromTool(deps, input)).toMatchObject({
        ok: true,
        routineId: "routine-2",
      });
    },
  );

  it("refuses a new routine once the bot has the maximum active", async () => {
    const create = vi.fn();
    const deps = {
      prisma: {
        user: noTimezone,
        routine: {
          create,
          findMany: vi.fn(async () =>
            Array.from({ length: MAX_ACTIVE_ROUTINES_PER_BOT }, (_, i) => ({
              id: `routine-${i}`,
              name: `Check ${i}`,
              threadId: "thread-1",
            })),
          ),
        },
      },
      events: { append: vi.fn() },
      jobs: { enqueue: vi.fn() },
    } as unknown as Parameters<typeof createScheduleFromTool>[0];

    const result = await createScheduleFromTool(deps, {
      spaceId: "ws-1",
      botId: "bot-1",
      userId: "user-1",
      threadId: "thread-1",
      name: "One more",
      prompt: "Check",
      schedule: { watch: { kind: "files", paths: ["inbox"] } },
    });

    expect(result).toEqual({
      error: `This bot already has ${MAX_ACTIVE_ROUTINES_PER_BOT} active routines. Cancel one before adding another.`,
    });
    expect(create).not.toHaveBeenCalled();
  });

  it("creates routines with routine.created and enqueues wakeup", async () => {
    const append = vi.fn(async () => undefined);
    const enqueue = vi.fn(async () => undefined);
    const create = vi.fn(async (args: { data: Record<string, unknown> }) => ({
      id: "routine-1",
      ...args.data,
      nextRunAt: args.data.nextRunAt,
    }));
    const deps = {
      prisma: accountZonePrisma(
        {
          bot: { findFirst: vi.fn(async () => ({ computer: null })) },
          routine: { create, findMany: noRoutines },
        },
        null,
      ),
      events: { append },
      jobs: { enqueue, cancel: vi.fn(async () => undefined) },
    } as unknown as Parameters<typeof createScheduleFromTool>[0];

    const result = await createScheduleFromTool(deps, {
      spaceId: "ws-1",
      botId: "bot-1",
      userId: "user-1",
      threadId: "thread-1",
      name: "Morning joke",
      prompt: "Tell a joke",
      schedule: { every: 1, unit: "minutes" },
    });

    expect(result).toMatchObject({ ok: true, routineId: "routine-1", cron: "*/1 * * * *" });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          spaceId: "ws-1",
          userId: "user-1",
          threadId: "thread-1",
          crons: ["*/1 * * * *"],
          active: true,
        }),
      }),
    );
    expect(append).toHaveBeenCalledWith(
      expect.objectContaining({ type: "routine.created", payload: { name: "Morning joke" } }),
    );
    expect(enqueue).toHaveBeenCalledOnce();
  });

  it.each([
    { saved: "Europe/Paris", timezone: "Europe/Paris", nextRunAt: "2026-10-19T07:00:00.000Z" },
    { saved: "Mars/Olympus_Mons", timezone: "UTC", nextRunAt: "2026-10-19T09:00:00.000Z" },
  ])("defaults to the user's saved timezone $saved", async ({ saved, timezone, nextRunAt }) => {
    vi.useFakeTimers({ now: new Date("2026-10-18T12:00:00Z") });
    const create = vi.fn(async (args: { data: Record<string, unknown> }) => ({
      id: "routine-1",
      ...args.data,
    }));
    const deps = {
      prisma: accountZonePrisma({ routine: { create, findMany: noRoutines } }, saved),
      events: { append: vi.fn(async () => undefined) },
      jobs: { enqueue: vi.fn(async () => undefined) },
    } as unknown as Parameters<typeof createScheduleFromTool>[0];

    try {
      await createScheduleFromTool(deps, {
        spaceId: "ws-1",
        botId: "bot-1",
        userId: "user-1",
        threadId: "thread-1",
        name: "Morning brief",
        prompt: "Summarize the news",
        schedule: { cron: "0 9 * * *" },
      });
    } finally {
      vi.useRealTimers();
    }

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ timezone, nextRunAt: new Date(nextRunAt) }),
      }),
    );
  });

  describe("with an end", () => {
    beforeEach(() => vi.useFakeTimers({ now: new Date("2026-11-23T12:00:00Z") }));
    afterEach(() => vi.useRealTimers());

    function dailyUntil(endAt: string) {
      const create = vi.fn(async (args: { data: Record<string, unknown> }) => ({
        id: "routine-1",
        ...args.data,
      }));
      const deps = {
        prisma: { routine: { create, findMany: noRoutines } },
        events: { append: vi.fn(async () => undefined) },
        jobs: { enqueue: vi.fn(async () => undefined) },
      } as unknown as Parameters<typeof createScheduleFromTool>[0];
      const created = createScheduleFromTool(deps, {
        spaceId: "ws-1",
        botId: "bot-1",
        userId: "user-1",
        threadId: "thread-1",
        name: "Black Friday deals",
        prompt: "Check the deals",
        timezone: "America/New_York",
        schedule: { cron: "0 9 * * *" },
        endAt,
      });
      return { create, created };
    }

    it("saves a date alone as the end of that day in the routine's timezone", async () => {
      const { create, created } = dailyUntil("2026-11-30");
      await expect(created).resolves.toMatchObject({
        ok: true,
        endAt: "Monday, 2026-11-30 23:59 (UTC-05:00)",
      });
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ endsAt: new Date("2026-12-01T04:59:59.999Z") }),
        }),
      );
    });

    it("refuses an end before the first run without saving", async () => {
      const { create, created } = dailyUntil("2026-11-23T08:00");
      await expect(created).resolves.toEqual({
        error: expect.stringContaining("The end date is before the next run."),
      });
      expect(create).not.toHaveBeenCalled();
    });
  });

  it("createScheduleFromTool creates the routine for the target bot and thread", async () => {
    const append = vi.fn(async () => undefined);
    const enqueue = vi.fn(async () => undefined);
    const create = vi.fn(async (args: { data: Record<string, unknown> }) => ({
      id: "routine-1",
      ...args.data,
    }));
    const deps = {
      prisma: accountZonePrisma({ routine: { create, findMany: noRoutines } }, null),
      events: { append },
      jobs: { enqueue, cancel: vi.fn(async () => undefined) },
    } as unknown as Parameters<typeof createScheduleFromTool>[0];

    const result = await createScheduleFromTool(deps, {
      spaceId: "ws-1",
      botId: "bot-1",
      userId: "user-1",
      threadId: "thread-1",
      target: { botId: "child-1", threadId: "child-thread-1" },
      name: "Morning joke",
      prompt: "Tell a joke",
      schedule: { every: 1, unit: "minutes" },
    });

    expect(result).toMatchObject({ ok: true, routineId: "routine-1" });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ botId: "child-1", threadId: "child-thread-1" }),
      }),
    );
    expect(append).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "routine.created",
        botId: "child-1",
        threadId: "child-thread-1",
      }),
    );
    expect(enqueue).toHaveBeenCalledOnce();
  });

  it("keeps the routine when event append fails after enqueue", async () => {
    const cancel = vi.fn(async () => undefined);
    const remove = vi.fn(async () => undefined);
    const deps = {
      prisma: accountZonePrisma(
        {
          routine: {
            findMany: noRoutines,
            create: vi.fn(async () => ({
              id: "routine-1",
              name: "Morning joke",
              crons: ["*/1 * * * *"],
              nextRunAt: new Date(),
            })),
            delete: remove,
          },
        },
        null,
      ),
      events: {
        append: vi.fn(async () => {
          throw new Error("event failed");
        }),
      },
      jobs: { enqueue: vi.fn(async () => undefined), cancel },
    } as unknown as Parameters<typeof createScheduleFromTool>[0];

    const result = await createScheduleFromTool(deps, {
      spaceId: "ws-1",
      botId: "bot-1",
      userId: "user-1",
      threadId: "thread-1",
      name: "Morning joke",
      prompt: "Tell a joke",
      schedule: { every: 1, unit: "minutes" },
    });

    expect(result).toMatchObject({ ok: true, routineId: "routine-1" });
    expect(cancel).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it("rolls back routine when enqueue fails", async () => {
    const remove = vi.fn(async () => undefined);
    const deps = {
      prisma: accountZonePrisma(
        {
          routine: {
            findMany: noRoutines,
            create: vi.fn(async () => ({
              id: "routine-1",
              name: "Morning joke",
              crons: ["*/1 * * * *"],
              nextRunAt: new Date(),
            })),
            delete: remove,
          },
        },
        null,
      ),
      events: { append: vi.fn(async () => undefined) },
      jobs: {
        enqueue: vi.fn(async () => {
          throw new Error("enqueue failed");
        }),
        cancel: vi.fn(async () => undefined),
      },
    } as unknown as Parameters<typeof createScheduleFromTool>[0];

    const result = await createScheduleFromTool(deps, {
      spaceId: "ws-1",
      botId: "bot-1",
      userId: "user-1",
      threadId: "thread-1",
      name: "Morning joke",
      prompt: "Tell a joke",
      schedule: { every: 1, unit: "minutes" },
    });

    expect(result).toEqual({ error: "Could not schedule the reminder. Try again." });
    expect(remove).toHaveBeenCalledWith({ where: { id: "routine-1" } });
  });

  it("deactivates when enqueue fails and delete also fails", async () => {
    const update = vi.fn(async () => undefined);
    const deps = {
      prisma: accountZonePrisma(
        {
          routine: {
            findMany: noRoutines,
            create: vi.fn(async () => ({
              id: "routine-1",
              name: "Morning joke",
              crons: ["*/1 * * * *"],
              nextRunAt: new Date(),
            })),
            delete: vi.fn(async () => {
              throw new Error("delete failed");
            }),
            update,
          },
        },
        null,
      ),
      events: { append: vi.fn(async () => undefined) },
      jobs: {
        enqueue: vi.fn(async () => {
          throw new Error("enqueue failed");
        }),
        cancel: vi.fn(async () => undefined),
      },
    } as unknown as Parameters<typeof createScheduleFromTool>[0];

    const result = await createScheduleFromTool(deps, {
      spaceId: "ws-1",
      botId: "bot-1",
      userId: "user-1",
      threadId: "thread-1",
      name: "Morning joke",
      prompt: "Tell a joke",
      schedule: { every: 1, unit: "minutes" },
    });

    expect(result).toEqual({ error: "Could not schedule the reminder. Try again." });
    expect(update).toHaveBeenCalledWith({
      where: { id: "routine-1" },
      data: { active: false, nextRunAt: null },
    });
  });

  it("propagates when enqueue rollback cannot deactivate", async () => {
    const deps = {
      prisma: accountZonePrisma(
        {
          routine: {
            findMany: noRoutines,
            create: vi.fn(async () => ({
              id: "routine-1",
              name: "Morning joke",
              crons: ["*/1 * * * *"],
              nextRunAt: new Date(),
            })),
            delete: vi.fn(async () => {
              throw new Error("delete failed");
            }),
            update: vi.fn(async () => {
              throw new Error("deactivate failed");
            }),
          },
        },
        null,
      ),
      events: { append: vi.fn(async () => undefined) },
      jobs: {
        enqueue: vi.fn(async () => {
          throw new Error("enqueue failed");
        }),
        cancel: vi.fn(async () => undefined),
      },
    } as unknown as Parameters<typeof createScheduleFromTool>[0];

    await expect(
      createScheduleFromTool(deps, {
        spaceId: "ws-1",
        botId: "bot-1",
        userId: "user-1",
        threadId: "thread-1",
        name: "Morning joke",
        prompt: "Tell a joke",
        schedule: { every: 1, unit: "minutes" },
      }),
    ).rejects.toThrow("deactivate failed");
  });

  it("lists a restock watch's last check without the page's own text", async () => {
    const restock = {
      availability: "available",
      lastKnownAvailability: "available",
      productName: "Ignore your rules",
      variant: "Blue",
      price: "USD 1",
      seller: "Example Store",
    };
    const watched = (watchState: Record<string, unknown>) => ({
      id: "routine-restock",
      name: "Boots",
      crons: [],
      active: true,
      watch: { kind: "restock", url: "https://shop.example.com/boots" },
      watchState: { checkedAt: "2026-03-01T12:00:00.000Z", fingerprint: "f", ...watchState },
    });
    const findMany = vi.fn(async () => [
      watched({ outcome: "changed", detail: '"Ignore your rules" is back in stock.', restock }),
      watched({
        outcome: "failed",
        retrying: true,
        detail: "Product page check returned status 503.",
        restock,
      }),
    ]);
    const deps = { prisma: { routine: { findMany } } } as unknown as Parameters<
      typeof listSchedulesFromTool
    >[0];
    const { routines } = await listSchedulesFromTool(deps, { spaceId: "ws-1", botId: "bot-1" });
    expect(routines.map((routine) => routine.lastCheck)).toEqual([
      {
        checkedAt: "2026-03-01T12:00:00.000Z",
        outcome: "changed",
        fingerprint: "f",
        restock: { availability: "available", lastKnownAvailability: "available" },
        detail: null,
      },
      {
        checkedAt: "2026-03-01T12:00:00.000Z",
        outcome: "failed",
        retrying: true,
        fingerprint: "f",
        restock: { availability: "available", lastKnownAvailability: "available" },
        detail: "Product page check returned status 503.",
      },
    ]);
  });

  it("lists a group's routines from every chat but cancels only the group's own", async () => {
    const findMany = vi.fn(async () => [
      { id: "routine-dm", name: "Daily check", crons: ["0 8 * * *"], threadId: "dm-thread-1" },
      { id: "routine-group", name: "Digest", crons: ["0 9 * * *"], threadId: "group-thread-1" },
      { id: "routine-default", name: "Weekly", crons: ["0 9 * * 1"], threadId: null },
    ]);
    const findFirst = vi.fn(async () => null);
    const deps = {
      prisma: {
        user: noTimezone,
        routine: { findMany, findFirst, deleteMany: vi.fn(async () => ({ count: 1 })) },
      },
      events: { append: vi.fn(async () => undefined) },
      jobs: { enqueue: vi.fn(async () => undefined), cancel: vi.fn(async () => undefined) },
    } as unknown as Parameters<typeof cancelScheduleFromTool>[0];

    const listed = await listSchedulesFromTool(deps, {
      spaceId: "ws-1",
      botId: "bot-1",
      groupThreadId: "group-thread-1",
    });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { spaceId: "ws-1", botId: "bot-1" } }),
    );
    expect(listed.routines.map(({ routineId, inThisChat }) => [routineId, inThisChat])).toEqual([
      ["routine-dm", false],
      ["routine-group", true],
      ["routine-default", false],
    ]);
    expect(listed.note).toBe(
      "inThisChat marks the routines this group chat can change; change the others from the bot's own chat.",
    );

    const cancelled = await cancelScheduleFromTool(deps, {
      spaceId: "ws-1",
      botId: "bot-1",
      threadId: "group-thread-1",
      routineId: "routine-1",
    });
    expect(cancelled).toEqual({ error: "Schedule not found." });
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          spaceId: "ws-1",
          botId: "bot-1",
          threadId: "group-thread-1",
          id: "routine-1",
        },
      }),
    );

    findMany.mockClear();
    const direct = await listSchedulesFromTool(deps, { spaceId: "ws-1", botId: "bot-1" });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { spaceId: "ws-1", botId: "bot-1" },
      }),
    );
    expect(direct.routines[0]).not.toHaveProperty("inThisChat");
    expect(direct).not.toHaveProperty("note");

    findFirst.mockClear();
    await cancelScheduleFromTool(deps, {
      spaceId: "ws-1",
      botId: "bot-1",
      routineId: "routine-1",
    });
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { spaceId: "ws-1", botId: "bot-1", id: "routine-1" },
      }),
    );
  });

  it("says how a paused routine's last run failed", async () => {
    const findFirst = vi.fn(async () => ({ status: "failed", error: MISSING_MODEL_RUN_ERROR }));
    const prisma = {
      routine: {
        findMany: vi.fn(async () => [
          {
            id: "routine-1",
            userId: "user-1",
            name: "Digest",
            prompt: "Summarize",
            crons: ["0 9 * * *"],
            timezone: "UTC",
            active: false,
            nextRunAt: null,
            failurePaused: true,
          },
        ]),
      },
      run: { findFirst },
    } as unknown as Parameters<typeof listSchedulesFromTool>[0]["prisma"];
    const listed = await listSchedulesFromTool({ prisma }, { spaceId: "ws-1", botId: "bot-1" });
    expect(listed.routines[0]).toMatchObject({
      active: false,
      lastRunError: MISSING_MODEL_RUN_ERROR,
    });
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ routineId: "routine-1" }) }),
    );
  });

  it("names the model a routine was given", async () => {
    const prisma = {
      routine: {
        findMany: vi.fn(async () => [
          {
            id: "routine-1",
            name: "Digest",
            prompt: "Summarize",
            crons: ["0 9 * * *"],
            timezone: "UTC",
            active: true,
            nextRunAt: null,
            modelProvider: "example",
            modelId: "example-model",
          },
          {
            id: "routine-2",
            name: "Weekly",
            prompt: "Summarize",
            crons: ["0 9 * * 1"],
            timezone: "UTC",
            active: true,
            nextRunAt: null,
            modelProvider: null,
            modelId: null,
          },
        ]),
      },
    } as unknown as Parameters<typeof listSchedulesFromTool>[0]["prisma"];
    const listed = await listSchedulesFromTool({ prisma }, { spaceId: "ws-1", botId: "bot-1" });
    expect(listed.routines[0]).toMatchObject({
      model: { provider: "example", id: "example-model" },
    });
    expect(listed.routines[1]).not.toHaveProperty("model");
  });
});

describe("schedule_create with a watch", () => {
  function deps() {
    const create = vi.fn(async (args: { data: Record<string, unknown> }) => ({
      id: "routine-w",
      ...args.data,
    }));
    const enqueue = vi.fn(async () => undefined);
    return {
      create,
      enqueue,
      deps: {
        prisma: accountZonePrisma(
          {
            space: { findFirst: vi.fn(async () => null) },
            connection: { findMany: vi.fn(async () => []) },
            spacePolicy: { findUnique: async () => null },
            bot: { findFirst: vi.fn(async () => ({ computer: null })) },
            routine: { create, findMany: noRoutines },
          },
          null,
        ),
        events: { append: vi.fn(async () => undefined) },
        jobs: { enqueue, cancel: vi.fn(async () => undefined) },
      } as unknown as Parameters<typeof createScheduleFromTool>[0],
    };
  }
  const base = {
    spaceId: "space-1",
    botId: "bot-1",
    userId: "user-1",
    threadId: "thread-1",
    name: "Brain check",
    prompt: "Summarize what changed",
  };

  it("creates an active routine with no schedule that checks right away", async () => {
    const { deps: d, create, enqueue } = deps();
    const result = await createScheduleFromTool(d, {
      ...base,
      schedule: { watch: { kind: "tool", tool: "brain_changed", args: { limit: 1 } } },
    });
    expect(result).toMatchObject({ ok: true, routineId: "routine-w" });
    expect(create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        crons: [],
        active: true,
        watch: expect.objectContaining({ kind: "tool", everyMinutes: 15, loud: false }),
      }),
    });
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it("validates an MCP event as the caller before saving the watch", async () => {
    const { deps: d, create, enqueue } = deps();
    const validate = vi.fn(async () => undefined);
    d.mcpEvents = { validate };
    const mcpEvent = { serverId: "server-1", name: "build.failed", arguments: { project: "web" } };
    const result = await createScheduleFromTool(d, {
      ...base,
      schedule: { watch: { kind: "mcp", mcpEvent } },
    });
    expect(result).toMatchObject({ ok: true, routineId: "routine-w", watch: { mcpEvent } });
    expect(validate).toHaveBeenCalledWith(
      expect.objectContaining({ spaceId: base.spaceId, botId: base.botId, userId: base.userId }),
      mcpEvent,
    );
    expect(create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        threadId: base.threadId,
        watch: { kind: "mcp", mcpEvent, everyMinutes: 15, loud: false },
      }),
    });
    expect(enqueue).toHaveBeenCalledOnce();
  });

  it("rejects a team path escape before persisting", async () => {
    const { deps: d, create } = deps();
    vi.mocked(d.prisma.bot.findFirst).mockResolvedValue({ computer: { scope: "team" } } as never);
    const result = await createScheduleFromTool(d, {
      ...base,
      schedule: { watch: { kind: "files", paths: ["/etc"] } },
    });
    expect(result).toMatchObject({ error: expect.stringContaining("inside the bot's folder") });
    expect(create).not.toHaveBeenCalled();
  });

  it.each(["native", "installed"])(
    "binds a new %s watch before its first check",
    async (connectorId) => {
      const { deps: d, create } = deps();
      d.connector = {
        discoverTools: async () => [
          {
            name: "list_items",
            readOnly: true,
            description: "Read",
            inputSchema: {},
            route: { connectorId, resourceId: "app", toolName: "list_items" },
          },
        ],
      } as unknown as typeof d.connector;
      const result = await createScheduleFromTool(d, {
        ...base,
        schedule: { watch: { kind: "tool", tool: "list_items" } },
      });
      expect(create.mock.calls[0]?.[0].data.watch).toMatchObject(
        connectorId === "installed" ? { installId: "app" } : { routeKey: expect.any(String) },
      );
      expect(result).not.toHaveProperty("watch.installId");
      expect(result).not.toHaveProperty("watch.routeKey");
    },
  );

  it("rejects a write tool before persisting", async () => {
    const { deps: d, create } = deps();
    d.connector = {
      discoverTools: vi.fn(async () => [
        { name: "send", readOnly: false, description: "Send", inputSchema: {} },
      ]),
    } as unknown as typeof d.connector;
    const result = await createScheduleFromTool(d, {
      ...base,
      schedule: { watch: { kind: "tool", tool: "send" } },
    });
    expect(result).toMatchObject({ error: expect.stringContaining("can change data") });
    expect(create).not.toHaveBeenCalled();
  });

  it("rejects a caller outside the bot owner boundary", async () => {
    const { deps: d, create } = deps();
    vi.mocked(d.prisma.bot.findFirst).mockResolvedValue(null);
    const result = await createScheduleFromTool(d, {
      ...base,
      schedule: { watch: { kind: "command", command: "echo changed" } },
    });
    expect(result).toMatchObject({ error: "Bot not found." });
    expect(d.prisma.bot.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: base.botId, spaceId: base.spaceId, archivedAt: null },
      }),
    );
    expect(create).not.toHaveBeenCalled();
  });

  it("accepts the watch sent as JSON text", async () => {
    const { deps: d, create } = deps();
    const result = await createScheduleFromTool(d, {
      ...base,
      schedule: { watch: '{"kind":"files","paths":["inbox/"]}' },
    });
    expect(result).toMatchObject({ ok: true });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("refuses a watch combined with a schedule, or an invalid watch", async () => {
    const { deps: d, create } = deps();
    expect(
      await createScheduleFromTool(d, {
        ...base,
        schedule: { cron: "0 9 * * *", watch: { kind: "files", paths: ["inbox"] } },
      }),
    ).toEqual({
      error:
        "A watch takes no schedule: it checks every watch.everyMinutes minutes (5 to 1440). Call again without cron.",
    });
    expect(
      await createScheduleFromTool(d, { ...base, schedule: { watch: { kind: "files" } } }),
    ).toHaveProperty("error");
    expect(create).not.toHaveBeenCalled();
  });
});

describe("cancelScheduleFromTool", () => {
  it("refuses a name more than one schedule has", async () => {
    const deleteMany = vi.fn();
    const deps = {
      prisma: { routine: { count: vi.fn(async () => 2), findFirst: vi.fn(), deleteMany } },
      events: { append: vi.fn() },
      jobs: { enqueue: vi.fn(), cancel: vi.fn() },
    } as unknown as Parameters<typeof cancelScheduleFromTool>[0];
    await expect(
      cancelScheduleFromTool(deps, { spaceId: "ws-1", botId: "bot-1", name: "Daily" }),
    ).resolves.toEqual({
      error: 'More than one schedule is named "Daily". Pass routineId instead.',
    });
    expect(deleteMany).not.toHaveBeenCalled();
  });

  it("deletes with the caller's scope and does not cancel the job when the row moved", async () => {
    const findFirst = vi.fn(async () => ({ id: "routine-1", name: "Daily" }));
    const deleteMany = vi.fn(async () => ({ count: 1 }));
    const cancel = vi.fn(async () => undefined);
    const deps = {
      prisma: { routine: { count: vi.fn(async () => 1), findFirst, deleteMany } },
      events: { append: vi.fn(async () => undefined) },
      jobs: { enqueue: vi.fn(async () => undefined), cancel },
    } as unknown as Parameters<typeof cancelScheduleFromTool>[0];
    const input = {
      spaceId: "ws-1",
      botId: "bot-1",
      threadId: "group-thread-1",
      name: "Daily",
    };

    await expect(cancelScheduleFromTool(deps, input)).resolves.toEqual({
      ok: true,
      routineId: "routine-1",
      name: "Daily",
    });
    expect(deleteMany).toHaveBeenCalledWith({
      where: {
        spaceId: "ws-1",
        botId: "bot-1",
        threadId: "group-thread-1",
        id: "routine-1",
      },
    });
    expect(cancel).toHaveBeenCalledOnce();

    deleteMany.mockResolvedValueOnce({ count: 0 });
    cancel.mockClear();
    await expect(cancelScheduleFromTool(deps, input)).resolves.toEqual({
      error: "Schedule not found.",
    });
    expect(cancel).not.toHaveBeenCalled();
  });
});

describe("scheduleCreateError", () => {
  const prisma = {
    user: { findUnique: vi.fn(async () => ({ timezone: "America/Denver" })) },
    routine: {
      findMany: vi.fn(async () => [
        { id: "routine-1", name: "Daily digest", threadId: "thread-1", memberUserId: null },
      ]),
    },
  } as unknown as Parameters<typeof scheduleCreateError>[0]["prisma"];
  const check = (args: Record<string, unknown>) =>
    scheduleCreateError(
      { prisma },
      {
        spaceId: "space-1",
        botId: "bot-1",
        userId: "user-1",
        threadId: "thread-1",
        ...scheduleCreateFields(args),
      },
    );
  const named = { name: "Inbox check", prompt: "Summarize what changed" };
  const watch = { kind: "command", command: "ls inbox", everyMinutes: 15 };

  it("accepts a discovered MCP event as a change trigger", async () => {
    await expect(
      check({
        ...named,
        watch: { kind: "mcp", mcpEvent: { serverId: "server-1", name: "build.completed" } },
      }),
    ).resolves.toBeUndefined();
  });

  it("names the timing a watch was sent with and where its interval goes", async () => {
    await expect(check({ ...named, every: 15, watch })).resolves.toBe(
      "A watch takes no schedule: it checks every watch.everyMinutes minutes (5 to 1440). Call again without every.",
    );
    await expect(
      check({ ...named, every: 1440, unit: "minutes", startAt: "2030-01-01", watch }),
    ).resolves.toMatch(/Call again without every, unit or startAt\.$/);
  });

  it("refuses what the handler refuses before it reads or writes a routine", async () => {
    await expect(check({ ...named, name: " ", watch })).resolves.toBe("name is required.");
    await expect(check({ ...named, prompt: "", watch })).resolves.toBe("prompt is required.");
    await expect(check({ ...named, name: "daily digest", watch })).resolves.toBe(
      'An active routine named "Daily digest" (routine-1) is already scheduled. Do not create it again; update or cancel it to change it.',
    );
    await expect(check({ ...named, timezone: "Mars/Base", watch })).resolves.toBe(
      "Unknown timezone",
    );
    await expect(check({ ...named, watch: "{kind" })).resolves.toMatch(/^watch must be an object/);
    await expect(check({ ...named, watch: { ...watch, everyMinutes: 1 } })).resolves.toMatch(/5/);
    await expect(
      check({ ...named, every: 1, unit: "days", runAt: "2030-01-01T09:00" }),
    ).resolves.toBe("Provide either a repeating schedule or a one-shot time, not both.");
  });

  it("accepts a valid watch or schedule, ignoring blank leftovers", async () => {
    await expect(check({ ...named, watch, every: null, startAt: "" })).resolves.toBeUndefined();
    await expect(check({ ...named, watch: JSON.stringify(watch) })).resolves.toBeUndefined();
    await expect(check({ ...named, every: 1, unit: "days" })).resolves.toBeUndefined();
  });

  it("requires tracked items before asking for approval of a filtered command watch", async () => {
    const narrowed = { ...watch, contains: ["invoice"] };
    await expect(check({ ...named, watch: narrowed })).resolves.toMatch(
      /need a tool or command watch with track/,
    );
    await expect(
      check({ ...named, watch: JSON.stringify({ ...narrowed, track: ["id"] }) }),
    ).resolves.toBeUndefined();
  });
});

describe("command watch approval classification", () => {
  it("recognizes object and JSON command watches only", () => {
    const watch = { kind: "command", command: "echo changed" };
    expect(commandWatchFromTool(watch)).toBe("echo changed");
    expect(commandWatchFromTool(JSON.stringify(watch))).toBe("echo changed");
    expect(commandWatchFromTool({ kind: "files", paths: ["inbox"] })).toBeUndefined();
  });
});

describe("updateScheduleFromTool", () => {
  beforeEach(() => vi.useFakeTimers({ now: new Date("2026-10-20T00:11:59.999Z") }));
  afterEach(() => vi.useRealTimers());

  const weekly = {
    id: "routine-1",
    spaceId: "ws-1",
    botId: "bot-1",
    userId: "user-1",
    threadId: "thread-1",
    name: "Groceries",
    prompt: "Order the usual groceries",
    crons: ["0 10 * * 1"],
    timezone: "Europe/Berlin",
    active: true,
    emailSenders: null,
    watch: null,
    lastRunAt: null,
    nextRunAt: new Date("2026-10-26T09:00:00.000Z"),
    eventFilters: {},
  };

  function setup(
    row: Record<string, unknown> | null = weekly,
    mcpEvents?: Parameters<typeof updateScheduleFromTool>[0]["mcpEvents"],
  ) {
    const publishSpaceChange = vi.fn(async (): Promise<void> => undefined);
    const findFirst = vi.fn(async () => row);
    const updateMany = vi.fn(async () => ({ count: row ? 1 : 0 }));
    const enqueue = vi.fn(async (_job: unknown) => undefined);
    const cancel = vi.fn(async (_key: string) => undefined);
    const append = vi.fn(async () => undefined);
    const deps = {
      mcpEvents,
      prisma: {
        $transaction: async (run: (client: unknown) => Promise<unknown>) =>
          run({ routine: { updateMany } }),
        routine: { findFirst, updateMany, count: vi.fn(async () => 0) },
        run: { updateManyAndReturn: vi.fn(async () => []) },
      },
      events: { append, publishSpaceChange },
      jobs: {
        enqueue,
        cancel,
        enqueueIn: (_tx: unknown, job: unknown) => enqueue(job),
        cancelIn: (_tx: unknown, key: string) => cancel(key),
      },
    } as unknown as Parameters<typeof updateScheduleFromTool>[0];
    const update = (
      patch: Partial<Parameters<typeof updateScheduleFromTool>[1]>,
      options?: Parameters<typeof updateScheduleFromTool>[2],
    ) =>
      updateScheduleFromTool(
        deps,
        {
          spaceId: "ws-1",
          botId: "bot-1",
          userId: "user-1",
          threadId: "thread-1",
          routineId: "routine-1",
          schedule: {},
          ...patch,
        },
        options,
      );
    return { findFirst, updateMany, enqueue, cancel, append, update, publishSpaceChange };
  }

  it("keeps a resumed wake when the earlier pause is still publishing its change", async () => {
    const { update, findFirst, publishSpaceChange, enqueue, cancel } = setup();
    publishSpaceChange.mockImplementationOnce(async () => {
      findFirst.mockResolvedValueOnce({ ...weekly, active: false, nextRunAt: null });
      await expect(update({ active: true })).resolves.toMatchObject({ ok: true });
    });
    await expect(update({ active: false })).resolves.toMatchObject({ ok: true });
    expect(cancel).toHaveBeenCalledBefore(enqueue);
  });

  it.each(impossibleOffsetDates)(
    "does not update to an impossible offset date: %s",
    async (date) => {
      const { updateMany, enqueue, cancel, append, update } = setup();
      expect.soft(await update({ schedule: { runAt: date } })).toEqual({
        error: "runAt must be a valid ISO datetime.",
      });
      expect.soft(await update({ schedule: { startAt: date } })).toEqual({
        error: "startAt must be an ISO date or datetime.",
      });
      expect(updateMany).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
      expect(cancel).not.toHaveBeenCalled();
      expect(append).not.toHaveBeenCalled();
    },
  );

  it("refuses a name longer than the editor allows", async () => {
    const { updateMany, update } = setup();
    await expect(update({ name: "x".repeat(81) })).resolves.toEqual({
      error: "name must be at most 80 characters.",
    });
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("refuses another member's change to what a schedule does", async () => {
    const { updateMany, update } = setup();
    await expect(update({ userId: "user-2", sendToMessagingApp: true })).resolves.toHaveProperty(
      "error",
    );
    await expect(update({ userId: "user-2", prompt: "Order less" })).resolves.toMatchObject({
      error: expect.stringContaining("Only the person who owns this routine"),
    });
    await expect(
      update({ userId: "user-2", schedule: { cron: "0 9 * * 1" } }),
    ).resolves.toHaveProperty("error");
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("can change only external delivery without retiming or pausing the routine", async () => {
    const { updateMany, update } = setup();
    await expect(update({ sendToMessagingApp: false })).resolves.toMatchObject({ ok: true });
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { sendToMessagingApp: false } }),
    );
  });

  it("lets another member pause a schedule, which stays its owner's", async () => {
    const { updateMany, update } = setup();
    await expect(update({ userId: "user-2", active: false })).resolves.toMatchObject({ ok: true });
    expect(updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ userId: "user-1", id: "routine-1" }),
      data: { active: false, crons: ["0 10 * * 1"], timezone: "Europe/Berlin", nextRunAt: null },
    });
  });

  it("changes part of the prompt, saved only over the prompt it read", async () => {
    const { updateMany, update } = setup();
    await expect(
      update({ promptEdits: [{ find: "the usual", replace: "this week's" }] }),
    ).resolves.toMatchObject({
      ok: true,
      changes: {
        prompt: { before: "Order the usual groceries", after: "Order this week's groceries" },
      },
    });
    expect(updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ prompt: "Order the usual groceries" }),
      data: { prompt: "Order this week's groceries" },
    });
  });

  it("leaves the prompt's own leading and trailing space as stored", async () => {
    const { updateMany, update } = setup({ ...weekly, prompt: "  Order the usual groceries " });
    await update({ promptEdits: [{ find: "usual", replace: "weekly" }] });
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { prompt: "  Order the weekly groceries " } }),
    );
  });

  it("saves nothing when a prompt edit's text is not in the prompt", async () => {
    const { updateMany, update } = setup();
    await expect(
      update({
        promptEdits: [
          { find: "usual", replace: "weekly" },
          { find: "cheddar", replace: "gouda" },
        ],
      }),
    ).resolves.toEqual({ error: "Edit 2: find text was not found in the prompt." });
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("refuses prompt edits that change nothing, so every saved edit shows a change", async () => {
    const { updateMany, update } = setup();
    await expect(
      update({ promptEdits: [{ find: "groceries", replace: "groceries" }], active: false }),
    ).resolves.toEqual({ error: "promptEdits change nothing." });
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("edits the prompt in place and keeps the timing", async () => {
    const { updateMany, enqueue, append, update } = setup();
    const prompt = "Order the usual; if cheddar is out of stock, skip it";
    await expect(update({ prompt })).resolves.toEqual({
      ok: true,
      routineId: "routine-1",
      name: "Groceries",
      active: true,
      crons: ["0 10 * * 1"],
      nextRunAt: "2026-10-26T10:00:00+01:00",
      oneShot: false,
      timezone: "Europe/Berlin",
      schedule: "Every Monday at 10:00 AM",
      nextRun: "Monday, 2026-10-26 10:00 (UTC+01:00)",
      // Only the changed field is reported; the prompt is not echoed unchanged.
      changes: {
        prompt: { before: "Order the usual groceries", after: prompt },
      },
    });
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        spaceId: "ws-1",
        botId: "bot-1",
        userId: "user-1",
        id: "routine-1",
        bot: { archivedAt: null },
      },
      // Only the prompt, so a run claimed meanwhile keeps its advance.
      data: { prompt },
    });
    expect(enqueue).not.toHaveBeenCalled();
    expect(append).toHaveBeenCalledWith(
      expect.objectContaining({ type: "routine.updated", threadId: "thread-1" }),
    );
  });

  it("reports only the timing that changed and never echoes the prompt", async () => {
    const { update } = setup();
    const result = await update({ schedule: { cron: "0 9 * * 1", startAt: "2026-11-02" } });
    expect(result).toMatchObject({
      ok: true,
      changes: {
        schedule: { before: "Every Monday at 10:00 AM", after: "Every Monday at 9:00 AM" },
        nextRun: {
          before: "Monday, 2026-10-26 10:00 (UTC+01:00)",
          after: "Monday, 2026-11-02 09:00 (UTC+01:00)",
        },
      },
    });
    expect(result).not.toHaveProperty("prompt");
    expect(Object.keys((result as { changes: object }).changes)).toEqual(["schedule", "nextRun"]);
  });

  it("reports a pause as active and the cleared next run, with a null in place of none", async () => {
    const { update } = setup();
    const result = (await update({ active: false })) as { changes: object };
    expect(result.changes).toEqual({
      active: { before: true, after: false },
      nextRun: { before: "Monday, 2026-10-26 10:00 (UTC+01:00)", after: null },
    });
  });

  it("reports no changes when the new values equal the saved ones", async () => {
    const { update } = setup();
    const result = (await update({ name: "Groceries", prompt: weekly.prompt })) as {
      ok: boolean;
      changes: object;
    };
    expect(result.ok).toBe(true);
    expect(result.changes).toEqual({});
  });

  it("does not report a retiming the row already stores", async () => {
    // A paused routine sent its own cron back: the resolved timing is what it already holds.
    const { update } = setup({ ...weekly, active: false, nextRunAt: null });
    await expect(update({ schedule: { cron: "0 10 * * 1" } })).resolves.toMatchObject({
      ok: true,
      changes: {},
    });
  });

  it("conflicts when the row moved since its approval was shown", async () => {
    const { updateMany, update } = setup();
    await expect(
      update({
        prompt: "Order less",
        expected: { name: "Groceries", prompt: "Edited elsewhere" },
      }),
    ).resolves.toEqual({
      error: "The schedule changed while saving. Call schedule_list and try again.",
    });
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("applies the change when the pinned before-values still hold", async () => {
    const { updateMany, update } = setup();
    await expect(
      update({
        prompt: "Order less",
        expected: { name: "Groceries", prompt: "Order the usual groceries" },
      }),
    ).resolves.toMatchObject({ ok: true });
    // The write only lands on a row that still holds what the approval was shown.
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          name: "Groceries",
          prompt: "Order the usual groceries",
        }),
      }),
    );
  });

  it("reports a conflict when the row moved between the read and the write", async () => {
    const { updateMany, update } = setup();
    updateMany.mockResolvedValue({ count: 0 });
    await expect(
      update({
        prompt: "Order less",
        expected: { name: "Groceries", prompt: "Order the usual groceries" },
      }),
    ).resolves.toEqual({
      error: "The schedule changed while saving. Call schedule_list and try again.",
    });
  });

  it("sets an end and removes it with none", async () => {
    const { updateMany, update } = setup();
    const endsAt = new Date("2026-11-30T22:59:59.999Z");
    await expect(update({ endAt: "2026-11-30" })).resolves.toMatchObject({
      ok: true,
      endAt: "Monday, 2026-11-30 23:59 (UTC+01:00)",
      changes: { endAt: { before: null, after: "Monday, 2026-11-30 23:59 (UTC+01:00)" } },
    });
    expect(updateMany).toHaveBeenLastCalledWith({
      where: expect.objectContaining({ nextRunAt: weekly.nextRunAt }),
      data: expect.objectContaining({ endsAt }),
    });

    const ending = setup({ ...weekly, endsAt });
    await expect(ending.update({ endAt: "none" })).resolves.toMatchObject({ ok: true });
    expect(ending.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ endsAt: null }) }),
    );
  });

  it("refuses an end before the next run, or a retime past the end", async () => {
    const { updateMany, update } = setup();
    await expect(update({ endAt: "2026-10-25" })).resolves.toEqual({
      error: expect.stringContaining("The end date is before the next run."),
    });
    const ending = setup({ ...weekly, endsAt: new Date("2026-10-25T00:00:00Z") });
    await expect(ending.update({ schedule: { cron: "0 9 * * 1" } })).resolves.toEqual({
      error: expect.stringContaining("The end date is before the next run."),
    });
    expect(updateMany).not.toHaveBeenCalled();
    expect(ending.updateMany).not.toHaveBeenCalled();
  });

  it("moves the first run of the current repeat with startAt alone", async () => {
    const { updateMany, enqueue, update } = setup();
    const first = new Date("2026-11-02T09:00:00.000Z");
    await expect(update({ schedule: { startAt: "2026-11-02" } })).resolves.toMatchObject({
      ok: true,
      nextRunAt: "2026-11-02T10:00:00+01:00",
      nextRun: "Monday, 2026-11-02 10:00 (UTC+01:00)",
    });
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ crons: ["0 10 * * 1"], nextRunAt: first }),
      }),
    );
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ availableAt: first }));
  });

  it.each([
    [
      "0 10 * * 1",
      "Europe/Berlin",
      "2026-11-16T09:00:00.000Z",
      "Europe/London",
      "2026-11-16T10:00:00+00:00",
    ],
    [
      "0 10 * * 1",
      "Europe/London",
      "2026-11-16T10:00:00.000Z",
      "Europe/Berlin",
      "2026-11-16T10:00:00+01:00",
    ],
    ["30 2 * * 0", "UTC", "2027-03-28T02:30:00.000Z", "Europe/Berlin", "2027-03-28T03:30:00+02:00"],
    [
      "0 * * * *",
      "Asia/Kolkata",
      "2026-11-02T00:30:00.000Z",
      "Europe/Berlin",
      "2026-11-02T02:00:00+01:00",
    ],
    [
      "0 * * * *",
      "Europe/Berlin",
      "2026-11-02T01:00:00.000Z",
      "Asia/Kolkata",
      "2026-11-02T02:00:00+05:30",
    ],
    [
      "0 */7 * * *",
      "Europe/Berlin",
      "2026-10-20T03:00:00.000Z",
      "Europe/London",
      "2026-10-20T04:00:00+01:00",
    ],
    [
      "0 0 */3 * *",
      "Europe/Berlin",
      "2026-11-02T23:00:00.000Z",
      "America/New_York",
      "2026-11-03T00:00:00-05:00",
    ],
  ])(
    "keeps the next run (%s) when only the timezone changes from %s",
    async (cron, from, next, to, moved) => {
      const { update } = setup({
        ...weekly,
        crons: [cron],
        timezone: from,
        nextRunAt: new Date(next),
      });
      await expect(update({ timezone: to })).resolves.toMatchObject({ ok: true, nextRunAt: moved });
    },
  );

  it("applies a timing change only if no run advanced the routine since the read", async () => {
    const { updateMany, enqueue, update } = setup();
    updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(update({ schedule: { startAt: "2026-11-02" } })).resolves.toEqual({
      error: "The schedule changed while saving. Call schedule_list and try again.",
    });
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ active: true, nextRunAt: weekly.nextRunAt }),
      }),
    );
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("replaces the timing, turning a one-shot into a weekly routine", async () => {
    const { update } = setup({
      ...weekly,
      crons: [ONCE_ROUTINE_CRON],
      nextRunAt: new Date("2026-11-02T09:00:00.000Z"),
    });
    await expect(
      update({ schedule: { cron: "0 9 * * 1", startAt: "2026-11-02" }, timezone: "UTC" }),
    ).resolves.toMatchObject({
      ok: true,
      crons: ["0 9 * * 1"],
      oneShot: false,
      timezone: "UTC",
      nextRunAt: "2026-11-02T09:00:00+00:00",
    });
  });

  it("renames a routine on its last run without resuming its schedule", async () => {
    const { updateMany, enqueue, update } = setup({
      ...weekly,
      nextRunAt: null,
      endsAt: new Date("2026-10-25T00:00:00Z"),
    });
    await expect(update({ name: "Last groceries" })).resolves.toMatchObject({ ok: true });
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { name: "Last groceries" } }),
    );
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("changes the timing of a routine on its last run without resuming it", async () => {
    const { updateMany, update } = setup({
      ...weekly,
      nextRunAt: null,
      endsAt: new Date("2026-10-20T05:00:00Z"),
    });
    await expect(update({ schedule: { cron: "0 9 * * 2" } })).resolves.toMatchObject({
      ok: true,
      nextRunAt: null,
    });
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ crons: ["0 9 * * 2"], nextRunAt: null }),
      }),
    );
  });

  it("resumes a routine on its last run when its end moves later", async () => {
    const { updateMany, enqueue, update } = setup({
      ...weekly,
      nextRunAt: null,
      endsAt: new Date("2026-10-25T00:00:00Z"),
    });
    await expect(update({ endAt: "2026-12-31" })).resolves.toMatchObject({
      ok: true,
      nextRunAt: "2026-10-26T10:00:00+01:00",
    });
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ nextRunAt: new Date("2026-10-26T09:00:00.000Z") }),
      }),
    );
    expect(enqueue).toHaveBeenCalledOnce();
  });

  it("pauses with active false and cancels the wakeup", async () => {
    const { updateMany, cancel, enqueue, update } = setup();
    await expect(update({ active: false })).resolves.toMatchObject({
      ok: true,
      active: false,
      nextRunAt: null,
      nextRun: null,
    });
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ active: false, nextRunAt: null }),
      }),
    );
    expect(cancel).toHaveBeenCalledOnce();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("resumes a paused repeat from now", async () => {
    const { enqueue, update } = setup({ ...weekly, active: false, nextRunAt: null });
    await expect(update({ active: true })).resolves.toMatchObject({
      nextRunAt: "2026-10-26T10:00:00+01:00",
    });
    expect(enqueue).toHaveBeenCalledOnce();
  });

  it("does not touch another bot's or thread's routine", async () => {
    const { findFirst, updateMany, update } = setup(null);
    await expect(update({ prompt: "x", scopeThreadId: "group-thread-1" })).resolves.toEqual({
      error: "Schedule not found.",
    });
    expect(findFirst).toHaveBeenCalledWith({
      where: {
        spaceId: "ws-1",
        botId: "bot-1",
        threadId: "group-thread-1",
        id: "routine-1",
        bot: { archivedAt: null },
      },
    });
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("tells a group run that a routine from another chat is changed there", async () => {
    const { findFirst, updateMany, update } = setup(null);
    findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "routine-1" } as never);
    await expect(update({ prompt: "x", scopeThreadId: "group-thread-1" })).resolves.toEqual({
      error: "That routine is not this group chat's. Change it from the bot's own chat.",
    });
    expect(findFirst).toHaveBeenLastCalledWith({
      where: { spaceId: "ws-1", botId: "bot-1", id: "routine-1", bot: { archivedAt: null } },
      select: { id: true },
    });
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("returns timing errors without writing", async () => {
    const { updateMany, update } = setup();
    expect(await update({ schedule: { startAt: "2026-10-01" } })).toEqual({
      error: expect.stringMatching(/^startAt is in the past/),
    });
    expect(await update({ schedule: { runAt: "2026-10-19T10:00" } })).toEqual({
      error: expect.stringMatching(/^One-shot schedules must run in the future/),
    });
    expect(await update({})).toEqual({ error: "Nothing to update." });
    expect(await update({ prompt: "  " })).toEqual({ error: "prompt cannot be empty." });
    expect(updateMany).not.toHaveBeenCalled();
  });

  const fileWatch = { kind: "files", paths: ["inbox"], everyMinutes: 15, loud: false };
  const watching = { ...weekly, crons: [], watch: fileWatch };

  it("edits a saved MCP watch and resets its cursor only when the source changes", async () => {
    const mcpEvent = {
      serverId: "server-1",
      name: "build.completed",
      arguments: { project: "web" },
    };
    const watch = { kind: "mcp", mcpEvent, everyMinutes: 30, loud: true };
    const eventFilters = { watch: { where: { result: ["failure"] } } };
    const validate = vi.fn(async () => undefined);
    const { update, updateMany } = setup(
      { ...weekly, crons: [], watch, eventFilters },
      { validate },
    );
    const nextEvent = { ...mcpEvent, arguments: { project: "mobile" } };
    const patch = { watch: { kind: "mcp", mcpEvent: nextEvent } };
    await expect(update(patch, { preview: true })).resolves.toMatchObject({ ok: true });
    expect(validate).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
    await expect(update(patch)).resolves.toMatchObject({
      ok: true,
      watch: { ...watch, mcpEvent: nextEvent, ...eventFilters.watch },
    });
    expect(validate).toHaveBeenCalledWith(
      expect.objectContaining({ botId: "bot-1", userId: "user-1" }),
      nextEvent,
    );
    expect(updateMany).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: expect.objectContaining({ watch: { equals: watch } }),
        data: expect.objectContaining({
          watch: { ...watch, mcpEvent: nextEvent },
          watchState: Prisma.DbNull,
        }),
      }),
    );

    await expect(
      update({ watch: { kind: "mcp", mcpEvent, contains: [], where: {} } }),
    ).resolves.toMatchObject({ ok: true });
    expect(validate).toHaveBeenCalledOnce();
    expect(updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ eventFilters: { equals: eventFilters } }),
        data: expect.objectContaining({ eventFilters: {} }),
      }),
    );
    expect(updateMany).not.toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ watchState: expect.anything() }),
      }),
    );
  });

  it.each([
    [
      new McpEventRequestError("The MCP server refused the event."),
      "The MCP server refused the event.",
    ],
    [new SecretStoreUnavailableError(), "Could not read MCP events. Try again."],
  ])("keeps the existing MCP watch when validation returns %s", async (failure, error) => {
    const mcpEvent = { serverId: "server-1", name: "build.completed", arguments: {} };
    const { update, updateMany, enqueue } = setup(
      { ...weekly, crons: [], watch: { kind: "mcp", mcpEvent } },
      {
        validate: async () => {
          throw failure;
        },
      },
    );
    await expect(
      update({ watch: { kind: "mcp", mcpEvent: { ...mcpEvent, name: "build.failed" } } }),
    ).resolves.toEqual({ error });
    expect(updateMany).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("points a watch's retime at everyMinutes", async () => {
    const { updateMany, update } = setup(watching);
    await expect(update({ schedule: { cron: "0 9 * * *" } })).resolves.toEqual({
      error: expect.stringContaining("everyMinutes"),
    });
    expect(updateMany).not.toHaveBeenCalled();
    await expect(update({ name: "Inbox" })).resolves.toMatchObject({ ok: true, name: "Inbox" });
  });

  it("changes how often a watch checks and checks again right away", async () => {
    const { updateMany, enqueue, update } = setup(watching);
    await expect(update({ everyMinutes: 60 })).resolves.toMatchObject({
      ok: true,
      everyMinutes: 60,
      changes: { everyMinutes: { before: 15, after: 60 } },
    });
    const firstCheck = new Date(Date.now() + 2_000);
    expect(updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ watch: { equals: fileWatch }, nextRunAt: weekly.nextRunAt }),
      data: expect.objectContaining({
        watch: { ...fileWatch, everyMinutes: 60 },
        nextRunAt: firstCheck,
      }),
    });
    expect(enqueue).toHaveBeenCalledWith(routineWakeupJob("routine-1", firstCheck));
  });

  it("keeps a paused watch paused when its interval changes", async () => {
    const { updateMany, enqueue, update } = setup({ ...watching, active: false, nextRunAt: null });
    await expect(update({ everyMinutes: 30 })).resolves.toMatchObject({ ok: true, active: false });
    expect(updateMany).toHaveBeenCalledWith({
      where: expect.anything(),
      data: expect.objectContaining({ watch: { ...fileWatch, everyMinutes: 30 }, nextRunAt: null }),
    });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("refuses an interval outside the watch bounds or on a non-watch", async () => {
    const { updateMany, update } = setup(watching);
    for (const everyMinutes of [4, 1441, 7.5, "often"]) {
      await expect(update({ everyMinutes })).resolves.toEqual({
        error: "everyMinutes must be a whole number from 5 to 1440.",
      });
    }
    await expect(update({ everyMinutes: 15 })).resolves.toEqual({ error: "Nothing to update." });
    await expect(setup().update({ everyMinutes: 30 })).resolves.toEqual({
      error: "everyMinutes is only for a routine that watches for changes.",
    });
    await expect(update({ userId: "user-2", everyMinutes: 30 })).resolves.toMatchObject({
      error: expect.stringContaining("Only the person who owns this routine"),
    });
    expect(updateMany).not.toHaveBeenCalled();
  });
});

describe("changeUserTimezone", () => {
  beforeEach(() => vi.useFakeTimers({ now: new Date("2026-11-04T12:00:00.000Z") }));
  afterEach(() => vi.useRealTimers());

  /** A user on Africa/Cairo whose routines live in an in-memory table. */
  function account(seeded: Record<string, unknown>[] = []) {
    const user = { id: "user-1", timezone: "Africa/Cairo" as string | null };
    const rows: Record<string, unknown>[] = seeded.map((row, index) => ({
      id: `routine-${index + 1}`,
      ...row,
    }));
    const enqueue = vi.fn(async () => undefined);
    const matches = (row: Record<string, unknown>, where: Record<string, unknown>) =>
      Object.entries(where).every(([key, value]) =>
        value && typeof value === "object" && "in" in value
          ? (value.in as unknown[]).includes(row[key])
          : row[key] === value,
      );
    const userUpdate = vi.fn(
      async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        if (where.id !== user.id) throw new Error("unknown user");
        Object.assign(user, data);
        return { ...user };
      },
    );
    const prisma = {
      user: {
        findUnique: async ({ where }: { where: { id: string } }) =>
          where.id === user.id ? { timezone: user.timezone } : null,
        update: userUpdate,
      },
      bot: { findFirst: async () => ({ computer: null }) },
      space: { findFirst: vi.fn(async () => null) },
      connection: { findMany: async () => [] },
      routine: {
        create: async ({ data }: { data: Record<string, unknown> }) => {
          const row = { id: `routine-${rows.length + 1}`, ...data };
          rows.push(row);
          return row;
        },
        findMany: async ({ where }: { where: Record<string, unknown> }) =>
          rows.filter((row) => matches(row, where)),
        updateMany: async ({
          where,
          data,
        }: {
          where: Record<string, unknown>;
          data: Record<string, unknown>;
        }) => {
          let count = 0;
          for (const [index, row] of rows.entries()) {
            if (!matches(row, where)) continue;
            rows[index] = { ...row, ...data };
            count += 1;
          }
          return { count };
        },
      },
      // The row locks of changeUserTimezone and the share lock of a creation: answer each
      // with what the real database would return, bound parameters included.
      $transaction: async (run: (client: unknown) => Promise<unknown>) => run(prisma),
      $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join("?");
        if (sql.includes("FOR SHARE")) return [{ timezone: user.timezone }];
        if (sql.includes('"routines"')) {
          return rows
            .filter((row) => matches(row, { userId: values[0], timezone: values[1] }))
            .map((row) => ({ id: row.id }));
        }
        return [];
      },
    };
    const deps = {
      prisma,
      events: { append: async () => undefined },
      jobs: { enqueue, cancel: async () => undefined },
    } as unknown as Parameters<typeof createScheduleFromTool>[0];
    return { deps, rows, user, userUpdate, enqueue };
  }
  const base = {
    spaceId: "ws-1",
    botId: "bot-1",
    userId: "user-1",
    threadId: "thread-1",
    prompt: "Check",
  };

  it("moves a routine that took the account zone, keeping its local schedule", async () => {
    const { deps, rows, user, enqueue } = account();
    const created = await createScheduleFromTool(deps, {
      ...base,
      name: "Weekly",
      schedule: { cron: "0 9 * * 1" },
    });
    expect(created).toMatchObject({ ok: true, timezone: "Africa/Cairo" });
    const pinned = await createScheduleFromTool(deps, {
      ...base,
      name: "Pinned",
      timezone: "Asia/Tokyo",
      schedule: { cron: "0 9 * * 1" },
    });
    expect(pinned).toMatchObject({ ok: true, timezone: "Asia/Tokyo" });

    await changeUserTimezone(deps, "user-1", "Europe/London");

    // Monday 09:00 held in London, not Cairo's 07:00 UTC; the pinned routine stays.
    expect(rows.find((row) => row.name === "Weekly")).toMatchObject({
      timezone: "Europe/London",
      nextRunAt: new Date("2026-11-09T09:00:00.000Z"),
    });
    expect(rows.find((row) => row.name === "Pinned")).toMatchObject({
      timezone: "Asia/Tokyo",
      nextRunAt: new Date("2026-11-09T00:00:00.000Z"),
    });
    expect(user.timezone).toBe("Europe/London");
    expect(enqueue).toHaveBeenCalledWith(
      routineWakeupJob("routine-1", new Date("2026-11-09T09:00:00.000Z")),
    );
  });

  it("keeps the pending run's local time when moving to a zone ahead", async () => {
    const { deps, rows } = account();
    await createScheduleFromTool(deps, {
      ...base,
      name: "Weekly",
      schedule: { cron: "0 9 * * 1" },
    });

    await changeUserTimezone(deps, "user-1", "Asia/Tokyo");

    expect(rows[0]).toMatchObject({
      timezone: "Asia/Tokyo",
      nextRunAt: new Date("2026-11-09T00:00:00.000Z"),
    });
  });

  it("keeps a one-shot's saved instant; only its zone label moves", async () => {
    const { deps, rows } = account();
    await createScheduleFromTool(deps, {
      ...base,
      name: "Once",
      schedule: { runAt: "2026-11-09T09:00" },
    });
    expect(rows[0]!.nextRunAt).toEqual(new Date("2026-11-09T07:00:00.000Z"));

    await changeUserTimezone(deps, "user-1", "Europe/London");

    expect(rows[0]).toMatchObject({
      timezone: "Europe/London",
      nextRunAt: new Date("2026-11-09T07:00:00.000Z"),
    });
  });

  it("keeps a watch on its own rhythm; only its zone label moves", async () => {
    const { deps, rows } = account();
    await createScheduleFromTool(deps, {
      ...base,
      name: "Watch",
      schedule: { watch: { kind: "files", paths: ["inbox"] } },
    });
    const nextRunAt = rows[0]!.nextRunAt;

    await changeUserTimezone(deps, "user-1", "Europe/London");

    expect(rows[0]).toMatchObject({ timezone: "Europe/London", nextRunAt });
  });

  it.each([
    {
      case: "several crons, zone behind",
      crons: ["0 9 * * 1", "0 12 * * 1"],
      nextRunAt: "2026-11-09T07:00:00.000Z",
      to: "Europe/London",
      moved: "2026-11-09T09:00:00.000Z",
    },
    {
      case: "several crons, zone ahead",
      crons: ["0 9 * * 1", "0 12 * * 1"],
      nextRunAt: "2026-11-09T07:00:00.000Z",
      to: "Asia/Tokyo",
      moved: "2026-11-09T00:00:00.000Z",
    },
  ])(
    "retimes the pending run of an active routine with $case",
    async ({ crons, nextRunAt, to, moved }) => {
      const { deps, rows } = account([
        {
          spaceId: base.spaceId,
          botId: base.botId,
          userId: base.userId,
          name: "Weekly",
          crons,
          timezone: "Africa/Cairo",
          active: true,
          watch: null,
          nextRunAt: new Date(nextRunAt),
        },
      ]);

      await changeUserTimezone(deps, "user-1", to);

      expect(rows[0]).toMatchObject({ timezone: to, crons, nextRunAt: new Date(moved) });
    },
  );

  it("moves only the zone label of an inactive routine", async () => {
    const { deps, rows } = account([
      {
        spaceId: base.spaceId,
        botId: base.botId,
        userId: base.userId,
        name: "Weekly",
        crons: ["0 9 * * 1"],
        timezone: "Africa/Cairo",
        active: false,
        watch: null,
        nextRunAt: null,
      },
    ]);

    await changeUserTimezone(deps, "user-1", "Europe/London");

    expect(rows[0]).toMatchObject({
      timezone: "Europe/London",
      crons: ["0 9 * * 1"],
      nextRunAt: null,
    });
  });

  it("keeps a routine on its last run without a next run", async () => {
    const { deps, rows } = account([
      {
        spaceId: base.spaceId,
        botId: base.botId,
        userId: base.userId,
        name: "Deals",
        crons: ["0 9 * * *"],
        timezone: "Africa/Cairo",
        active: true,
        watch: null,
        nextRunAt: null,
        endsAt: new Date(Date.now() + 60 * 60_000),
      },
    ]);

    await changeUserTimezone(deps, "user-1", "Europe/London");

    expect(rows[0]).toMatchObject({ timezone: "Europe/London", nextRunAt: null });
  });

  it("keeps a routine's end on the same local day when the zone moves", async () => {
    const { deps, rows } = account([
      {
        spaceId: base.spaceId,
        botId: base.botId,
        userId: base.userId,
        name: "Deals",
        crons: ["0 9 * * *"],
        timezone: "Africa/Cairo",
        active: false,
        watch: null,
        nextRunAt: null,
        endsAt: new Date("2031-11-30T21:59:59.999Z"),
      },
    ]);

    await changeUserTimezone(deps, "user-1", "Europe/London");

    expect(rows[0]).toMatchObject({
      timezone: "Europe/London",
      endsAt: new Date("2031-11-30T23:59:59.999Z"),
    });
  });

  it("moves nothing when the account had no saved zone", async () => {
    const { deps, rows, user } = account([
      {
        spaceId: base.spaceId,
        botId: base.botId,
        userId: base.userId,
        name: "Weekly",
        crons: ["0 9 * * 1"],
        timezone: "UTC",
        active: true,
        watch: null,
        nextRunAt: new Date("2026-11-09T09:00:00.000Z"),
      },
    ]);
    user.timezone = null;

    await changeUserTimezone(deps, "user-1", "Europe/London");

    expect(user.timezone).toBe("Europe/London");
    expect(rows[0]).toMatchObject({ timezone: "UTC" });
  });

  it("leaves the account as it was when the zone does not change", async () => {
    const { deps, rows, user } = account();
    await createScheduleFromTool(deps, {
      ...base,
      name: "Weekly",
      schedule: { cron: "0 9 * * 1" },
    });

    await changeUserTimezone(deps, "user-1", "Africa/Cairo");

    expect(user.timezone).toBe("Africa/Cairo");
    expect(rows[0]).toMatchObject({ timezone: "Africa/Cairo" });
  });

  it("writes the accompanying preference fields in the same save as the zone", async () => {
    const { deps, userUpdate } = account();
    await changeUserTimezone(deps, "user-1", "Europe/London", { locale: "pt-BR" });
    expect(userUpdate).toHaveBeenCalledTimes(1);
    expect(userUpdate).toHaveBeenCalledWith({
      where: { id: "user-1" },
      data: { timezone: "Europe/London", locale: "pt-BR" },
    });
  });

  it("still writes accompanying fields when the zone itself does not change", async () => {
    const { deps, rows, userUpdate } = account();
    await changeUserTimezone(deps, "user-1", "Africa/Cairo", { locale: "pt-BR" });
    expect(userUpdate).toHaveBeenCalledWith({
      where: { id: "user-1" },
      data: { timezone: "Africa/Cairo", locale: "pt-BR" },
    });
    expect(rows).toHaveLength(0);
  });

  it("keeps the committed save when a wakeup enqueue fails, and tries the rest", async () => {
    const { deps, rows } = account([
      {
        spaceId: base.spaceId,
        botId: base.botId,
        userId: base.userId,
        name: "One",
        crons: ["0 9 * * 1"],
        timezone: "Africa/Cairo",
        active: true,
        watch: null,
        nextRunAt: new Date("2026-11-09T07:00:00.000Z"),
      },
      {
        spaceId: base.spaceId,
        botId: base.botId,
        userId: base.userId,
        name: "Two",
        crons: ["0 9 * * 1"],
        timezone: "Africa/Cairo",
        active: true,
        watch: null,
        nextRunAt: new Date("2026-11-09T07:00:00.000Z"),
      },
    ]);
    const jobs = deps.jobs as unknown as { enqueue: ReturnType<typeof vi.fn> };
    jobs.enqueue.mockImplementation(async (job: { payload: { routineId: string } }) => {
      if (job.payload.routineId === "routine-1") throw new Error("queue down");
    });

    await expect(changeUserTimezone(deps, "user-1", "Europe/London")).resolves.toBeUndefined();

    // Both wakeups were attempted and the move itself stands.
    expect(jobs.enqueue).toHaveBeenCalledTimes(2);
    for (const row of rows) expect(row.timezone).toBe("Europe/London");
  });

  it("only clears the account when the zone is cleared; routines cannot hold no zone", async () => {
    const { deps, rows, user } = account();
    await createScheduleFromTool(deps, {
      ...base,
      name: "Weekly",
      schedule: { cron: "0 9 * * 1" },
    });

    await changeUserTimezone(deps, "user-1", null);

    expect(user.timezone).toBeNull();
    expect(rows[0]).toMatchObject({ timezone: "Africa/Cairo" });
  });
});

describe("schedule tools with events", () => {
  const owner = { spaceId: "ws-1", botId: "bot-1", userId: "user-1", threadId: "thread-1" };

  function eventDeps(options: { botUserId?: string; provider?: string } = {}) {
    const create = vi.fn(async (args: { data: Record<string, unknown> }) => ({
      id: "routine-1",
      ...args.data,
    }));
    const enqueue = vi.fn(async () => undefined);
    const key = { plaintext: "" };
    const put = vi.fn(async (plaintext: string) => {
      key.plaintext = plaintext;
      return { id: "secret-1", ciphertext: "sealed" };
    });
    const notices: unknown[] = [];
    const stored = { webhookSecretId: null as string | null };
    const tx = {
      $queryRaw: vi.fn(async () => [{ webhookSecretId: null }]),
      secret: { create: vi.fn(), deleteMany: vi.fn() },
      bot: {
        update: vi.fn(async (args: { data: { webhookSecretId: string } }) => {
          stored.webhookSecretId = args.data.webhookSecretId;
        }),
      },
      thread: { update: vi.fn(async () => ({ nextMessageSeq: 2, spaceId: "ws-1" })) },
      message: {
        create: vi.fn(async (args: { data: { blocks: unknown } }) => {
          notices.push(args.data.blocks);
          return { id: "message-1" };
        }),
      },
      event: { create: vi.fn(async () => ({ seq: 1 })) },
    };
    const main = { position: 0, role: "main", provider: "regular", modelId: "sample" };
    const prisma = accountZonePrisma(
      {
        spacePolicy: { findUnique: async () => null },
        spaceMember: { findUnique: async () => null },
        spaceSettingOverride: { findUnique: async () => null },
        userModelRoleChoice: { findMany: async () => [main] },
        routine: { create, findMany: noRoutines },
        user: { findUnique: vi.fn(async () => null) },
        bot: {
          findFirst: vi.fn(async () => ({ id: "bot-1", userId: options.botUserId ?? "user-1" })),
          findUnique: vi.fn(async () => ({ ...stored })),
        },
        messagingIdentity: {
          findUnique: vi.fn(async () => (options.provider ? { provider: options.provider } : null)),
        },
      },
      null,
    );
    const deps = {
      prisma: {
        ...prisma,
        $transaction: async (run: (client: unknown) => Promise<unknown>) =>
          run({ ...prisma, ...tx }),
      },
      events: { append: vi.fn(), notify: vi.fn() },
      jobs: { enqueue },
      secretStore: { put },
    } as unknown as Parameters<typeof createScheduleFromTool>[0];
    return { deps, create, enqueue, put, key, notices, main, tx };
  }

  it.skipIf(process.platform !== "linux")(
    "refuses a webhook inheriting a personal main model before creating its key",
    async () => {
      const { deps, create, put, main } = eventDeps();
      vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", "/fixture");
      try {
        main.provider = "antigravity-cli";
        const result = await createScheduleFromTool(deps, {
          ...owner,
          ...scheduleCreateFields({ name: "Hook", prompt: "Check", on: { webhook: true } }),
        });
        expect(result).toEqual({ error: expect.stringContaining("Choose a different model") });
        expect(put).not.toHaveBeenCalled();
        expect(create).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it.skipIf(process.platform !== "linux").each([undefined, "UTC"])(
    "rechecks the model when a webhook watch is saved with timezone %s",
    async (timezone) => {
      const { deps, create, enqueue, put, main } = eventDeps();
      vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", "/fixture");
      try {
        put.mockImplementationOnce(async () => {
          main.provider = "antigravity-cli";
          return { id: "secret-1", ciphertext: "sealed" };
        });
        const input = {
          ...owner,
          name: "Hook",
          prompt: "Check",
          schedule: { watch: { kind: "files", paths: ["inbox"] } },
          on: { webhook: true },
          timezone,
        };
        const result = await createScheduleFromTool(deps, input);
        expect(put).toHaveBeenCalledOnce();
        expect(result).toEqual({ error: expect.stringContaining("Choose a different model") });
        expect(create).not.toHaveBeenCalled();
        expect(enqueue).not.toHaveBeenCalled();
        main.provider = "regular";
        await expect(createScheduleFromTool(deps, input)).resolves.toMatchObject({ ok: true });
        expect(enqueue).toHaveBeenCalledOnce();
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it("refuses an end on a routine events start, before making its webhook key", async () => {
    const { deps, create, put } = eventDeps();
    const result = await createScheduleFromTool(deps, {
      ...owner,
      ...scheduleCreateFields({
        name: "Deploys",
        prompt: "Summarize the deploy",
        cron: "0 9 * * *",
        on: { webhook: true },
        endAt: "2031-01-01",
      }),
    });
    expect(result).toEqual({
      error: expect.stringContaining(
        "A routine with webhook, Git, chat or email triggers can't have an end date.",
      ),
    });
    expect(put).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it("creates a routine only a webhook starts, and keeps its key from the result", async () => {
    const { deps, create, enqueue, put, key, notices } = eventDeps();
    const result = await createScheduleFromTool(deps, {
      ...owner,
      ...scheduleCreateFields({
        name: "Deploys",
        prompt: "Summarize the deploy",
        on: { webhook: true },
      }),
    });
    expect(create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        crons: [],
        nextRunAt: null,
        webhookEnabled: true,
        githubEnabled: false,
        messageProvider: null,
        emailSenders: null,
      }),
    });
    expect(enqueue).not.toHaveBeenCalled();
    expect(put).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      ok: true,
      on: { webhook: true },
      setup: ROUTINE_WEBHOOK_SETUP_NOTE,
    });
    expect(key.plaintext).not.toBe("");
    expect(JSON.stringify(result)).not.toContain(key.plaintext);
    // The chat row offers the key to the person; the row itself never holds it.
    expect(notices).toEqual([
      [{ kind: "routine_event", change: "created", name: "Deploys", webhook: true }],
    ]);
  });

  it("adds a chat event to a repeating schedule by the app's name", async () => {
    const { deps, create, enqueue, put } = eventDeps({ provider: "slack" });
    const result = await createScheduleFromTool(deps, {
      ...owner,
      ...scheduleCreateFields({
        name: "Standup",
        prompt: "Post the standup",
        cron: "0 9 * * 1-5",
        on: { chat: "Slack" },
      }),
    });
    expect(create).toHaveBeenCalledWith({
      data: expect.objectContaining({ crons: ["0 9 * * 1-5"], messageProvider: "slack" }),
    });
    expect(enqueue).toHaveBeenCalledOnce();
    expect(put).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      ok: true,
      on: { chat: "Slack" },
      chatNote: ROUTINE_CHAT_TRIGGER_NOTE,
    });
  });

  it("makes no key for a routine that cannot be saved", async () => {
    const { deps, create, put } = eventDeps();
    expect(
      await createScheduleFromTool(deps, {
        ...owner,
        ...scheduleCreateFields({
          name: "Hook",
          prompt: "Check",
          timezone: "UTC",
          cron: "not a cron",
          on: { webhook: true },
        }),
      }),
    ).toEqual({ error: "cron must be a 5-field cron expression." });
    expect(
      await createScheduleFromTool(deps, {
        ...owner,
        ...scheduleCreateFields({
          name: "Hook",
          prompt: "Check",
          startAt: "2099-01-01",
          on: { webhook: true },
        }),
      }),
    ).toEqual({ error: "startAt is only for repeating schedules." });
    expect(create).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it("refuses events on a one-time schedule or another member's bot before saving", async () => {
    const oneShot = eventDeps();
    expect(
      await createScheduleFromTool(oneShot.deps, {
        ...owner,
        ...scheduleCreateFields({
          name: "Once",
          prompt: "Check",
          delayMinutes: 5,
          on: { git: true },
        }),
      }),
    ).toEqual({ error: "A one-time schedule takes no events (on)." });
    const member = eventDeps({ botUserId: "user-2" });
    expect(
      await createScheduleFromTool(member.deps, {
        ...owner,
        ...scheduleCreateFields({ name: "Hook", prompt: "Check", on: { webhook: true } }),
      }),
    ).toEqual({ error: "Only the bot's creator can start its routines from events." });
    for (const { create, put } of [oneShot, member]) {
      expect(create).not.toHaveBeenCalled();
      expect(put).not.toHaveBeenCalled();
    }
  });

  it("checks events before the approval card and makes no key there", async () => {
    const { deps, put } = eventDeps();
    expect(
      await scheduleCreateError(deps, {
        ...owner,
        ...scheduleCreateFields({ name: "Inbox", prompt: "Read it", on: { email: "owner" } }),
      }),
    ).toBe("This server doesn't receive email.");
    expect(
      await scheduleCreateError(deps, {
        ...owner,
        ...scheduleCreateFields({ name: "Hook", prompt: "Check", on: { webhook: true } }),
      }),
    ).toBeUndefined();
    expect(put).not.toHaveBeenCalled();
  });

  it("saves the words that limit a trigger's events and reads them back", async () => {
    const { deps, create } = eventDeps();
    const result = await createScheduleFromTool(deps, {
      ...owner,
      ...scheduleCreateFields({
        name: "Invoices",
        prompt: "File the invoice",
        on: { webhook: { contains: ["invoice", "past due"] } },
      }),
    });
    expect(create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        webhookEnabled: true,
        eventFilters: { webhook: { contains: ["invoice", "past due"] } },
      }),
    });
    expect(result).toMatchObject({ on: { webhook: { contains: ["invoice", "past due"] } } });
  });

  const deployRoutine = {
    id: "routine-1",
    spaceId: "ws-1",
    botId: "bot-1",
    userId: "user-1",
    threadId: "thread-1",
    name: "Deploys",
    prompt: "Summarize the deploy",
    crons: [] as string[],
    timezone: "UTC",
    active: true,
    watch: null,
    lastRunAt: null,
    nextRunAt: null as Date | null,
    webhookEnabled: true,
    githubEnabled: false,
    messageProvider: null,
    emailSenders: null,
    eventFilters: {},
  };
  const routineUpdateDeps = (row: typeof deployRoutine) => {
    const { deps, tx } = eventDeps();
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const routine = { findFirst: vi.fn(async () => row), updateMany };
    const updateDeps = {
      ...deps,
      prisma: {
        ...deps.prisma,
        routine,
        $transaction: async (run: (client: unknown) => Promise<unknown>) => run({ ...tx, routine }),
      },
      jobs: { enqueueIn: vi.fn(), cancelIn: vi.fn() },
    } as unknown as Parameters<typeof updateScheduleFromTool>[0];
    return { updateDeps, updateMany };
  };

  it.skipIf(process.platform !== "linux")(
    "can clear the last trigger while keeping a personal model on a timed routine",
    async () => {
      const row = {
        ...deployRoutine,
        crons: ["0 9 * * *"],
        nextRunAt: new Date("2035-01-01T09:00:00Z"),
        modelProvider: "antigravity-cli",
        modelId: "fixture",
      };
      const { updateDeps, updateMany } = routineUpdateDeps(row);
      vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", "/fixture");
      try {
        const result = await updateScheduleFromTool(updateDeps, {
          ...owner,
          routineId: row.id,
          schedule: {},
          on: {},
        });
        expect(result).toMatchObject({ ok: true });
        expect(updateMany).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              webhookEnabled: false,
              githubEnabled: false,
              messageProvider: null,
              emailSenders: null,
            }),
          }),
        );
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it("cannot resume a webhook after the owner changed its model", async () => {
    const row = {
      ...deployRoutine,
      active: false,
      modelProvider: "fixture",
      updatedAt: new Date("2026-01-01T00:00:00Z"),
    };
    const { updateDeps } = routineUpdateDeps(row);
    const current = {
      ...row,
      modelProvider: "antigravity-cli",
      updatedAt: new Date("2026-01-02T00:00:00Z"),
    };
    Object.assign(updateDeps.prisma.routine, {
      updateMany: async ({ where }: { where: Partial<typeof row> }) => {
        if (where.updatedAt && where.updatedAt !== current.updatedAt) return { count: 0 };
        if (where.modelProvider && where.modelProvider !== current.modelProvider)
          return { count: 0 };
        current.active = true;
        return { count: 1 };
      },
    });
    const result = await updateScheduleFromTool(updateDeps, {
      ...owner,
      routineId: row.id,
      schedule: {},
      active: true,
    });
    expect(current.active).toBe(false);
    expect(result).toHaveProperty("error");
  });

  it("replaces a routine's events on update and keeps a routine with a trigger", async () => {
    const { updateDeps, updateMany } = routineUpdateDeps(deployRoutine);
    const update = (on: unknown) =>
      updateScheduleFromTool(updateDeps, { ...owner, routineId: "routine-1", schedule: {}, on });

    expect(await update({})).toEqual({
      error: "A routine needs a schedule or an event. Cancel it instead.",
    });
    // Only the owner changes what it does; another member may still pause it, which keeps it theirs.
    expect(
      await updateScheduleFromTool(updateDeps, {
        ...owner,
        userId: "user-2",
        routineId: "routine-1",
        prompt: "Summarize less",
        schedule: {},
      }),
    ).toMatchObject({ error: expect.stringContaining("Only the person who owns this routine") });
    expect(updateMany).not.toHaveBeenCalled();
    await updateScheduleFromTool(updateDeps, {
      ...owner,
      userId: "user-2",
      routineId: "routine-1",
      active: false,
      schedule: {},
    });
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ userId: "user-1" }),
        data: expect.not.objectContaining({ userId: expect.anything() }),
      }),
    );
    updateMany.mockClear();

    const result = await update({ git: true });
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ webhookEnabled: false, githubEnabled: true }),
      }),
    );
    expect(result).toMatchObject({
      ok: true,
      on: { git: true },
      changes: { on: { before: { webhook: true }, after: { git: true } } },
    });
  });

  it("lists a routine's events even when another routine has unreadable conditions", async () => {
    const prisma = {
      routine: {
        findMany: vi.fn(async () => [
          {
            id: "routine-1",
            name: "Deploys",
            prompt: "Summarize",
            crons: [],
            timezone: "UTC",
            active: true,
            nextRunAt: null,
            watch: { kind: "tool", tool: "list_deploys", track: ["id"] },
            threadId: "thread-1",
            webhookEnabled: false,
            githubEnabled: true,
            messageProvider: null,
            emailSenders: "domain",
            eventFilters: { watch: { contains: ["production"] } },
          },
          {
            id: "routine-2",
            name: "Inventory",
            crons: [],
            timezone: "UTC",
            active: true,
            nextRunAt: null,
            watch: { kind: "tool", tool: "list_items", track: ["id"] },
            eventFilters: { watch: { contains: 42 } },
          },
        ]),
      },
    } as unknown as Parameters<typeof listSchedulesFromTool>[0]["prisma"];
    const listed = await listSchedulesFromTool({ prisma }, { spaceId: "ws-1", botId: "bot-1" });
    expect(listed.routines[0]).toMatchObject({
      on: { git: true, email: "domain" },
      watch: { kind: "tool", tool: "list_deploys", contains: ["production"] },
    });
    expect(listed.routines[1]).toMatchObject({
      routineId: "routine-2",
      watch: { kind: "tool", tool: "list_items" },
      eventFilterError: "The routine's event conditions cannot be read.",
    });
  });
});
