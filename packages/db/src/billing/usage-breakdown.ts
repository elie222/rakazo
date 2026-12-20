import type { Actor, UsageBreakdown, UsageBreakdownInput, UsageFigure } from "@rakazo/contracts";
import { MediaModelRoleSchema } from "@rakazo/contracts";
import { validTimezoneOrUtc, wallClock, zonedDateTime } from "@rakazo/core";
import type { PrismaClient } from "../database/client.js";
import { Prisma } from "../database/client.js";
import { runAsSystem } from "../database/row-security.js";

/**
 * Images and videos made on a member's own key. They count no tokens, and one without a known cost
 * leaves the cost total to the others, so neither makes a total unknown.
 */
export const MEDIA_OPERATION_KINDS = [...MediaModelRoleSchema.options];
const DAY_MS = 86_400_000;
const isMedia = Prisma.sql`u."operationKind" IN (${Prisma.join(MEDIA_OPERATION_KINDS)})`;

type Measures = {
  modelCalls: number | null;
  inputTokens: number | null;
  inputComplete: boolean | null;
  outputTokens: number | null;
  outputComplete: boolean | null;
  totalTokens: number | null;
  totalComplete: boolean | null;
  costUsd: number | null;
  costComplete: boolean | null;
};
type Totals = Measures & { runs: number };
const RANGE_DAYS = { today: 1, "7d": 7, "30d": 30 } as const;
type BreakdownRow = {
  totals: Totals & { unpricedCalls: number | null };
  models: (Totals & {
    provider: string;
    model: string;
    cachedTokens: number | null;
    cachedComplete: boolean | null;
  })[];
  days: (Measures & { day: number })[];
  bots: (Totals & { botId: string; name: string | null; deleted: boolean })[];
  modelOptions: { provider: string; model: string }[];
  routines: (Totals & { routineId: string | null; name: string | null; botName: string | null })[];
};

const nextDay = (day: string) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10);

/**
 * Each figure summed over the calls that reported it, naming in `partial` those some calls did
 * not. A partial sum of zero says nothing about the rest, so it is unknown. `nothing` is what a
 * complete figure with no calls behind it reads as: a group of media only has no token count.
 */
export function knownFigures<Figure extends UsageFigure>(
  figures: Record<Figure, { sum: number | null; complete: boolean | null }>,
  nothing: 0 | null = null,
) {
  const values = {} as Record<Figure, number | null>;
  const partial: UsageFigure[] = [];
  for (const figure of Object.keys(figures) as Figure[]) {
    const { sum, complete } = figures[figure];
    values[figure] = complete ? (sum ?? nothing) : sum || null;
    if (!complete && sum) partial.push(figure);
  }
  return { ...values, ...(partial.length > 0 ? { partial } : {}) };
}

const measuredFigures = (row: Measures) => ({
  inputTokens: { sum: row.inputTokens, complete: row.inputComplete },
  outputTokens: { sum: row.outputTokens, complete: row.outputComplete },
  totalTokens: { sum: row.totalTokens, complete: row.totalComplete },
  costUsd: { sum: row.costUsd, complete: row.costComplete },
});
const totalsOf = (row: Measures, nothing: 0 | null = null) => ({
  modelCalls: row.modelCalls ?? 0,
  ...knownFigures(measuredFigures(row), nothing),
});

const NO_USAGE: Measures = {
  modelCalls: 0,
  inputTokens: 0,
  inputComplete: true,
  outputTokens: 0,
  outputComplete: true,
  totalTokens: 0,
  totalComplete: true,
  costUsd: 0,
  costComplete: true,
};
const addMeasures = (a: Measures, b: Measures): Measures => ({
  modelCalls: (a.modelCalls ?? 0) + (b.modelCalls ?? 0),
  inputTokens: (a.inputTokens ?? 0) + (b.inputTokens ?? 0),
  inputComplete: !!a.inputComplete && !!b.inputComplete,
  outputTokens: (a.outputTokens ?? 0) + (b.outputTokens ?? 0),
  outputComplete: !!a.outputComplete && !!b.outputComplete,
  totalTokens: (a.totalTokens ?? 0) + (b.totalTokens ?? 0),
  totalComplete: !!a.totalComplete && !!b.totalComplete,
  costUsd: (a.costUsd ?? 0) + (b.costUsd ?? 0),
  costComplete: !!a.costComplete && !!b.costComplete,
});

async function memberTimezone(prisma: PrismaClient, userId: string) {
  const member = await prisma.user.findUnique({
    where: { id: userId },
    select: { timezone: true },
  });
  return validTimezoneOrUtc(member?.timezone ?? "UTC");
}

const firstDayOf = (lastDay: string, days: number) =>
  new Date(Date.parse(`${lastDay}T00:00:00Z`) - (days - 1) * DAY_MS).toISOString().slice(0, 10);

/** Where `readUsageBreakdown` starts a window of `days`: local midnight, that many days back. */
export function usageWindowStart(prisma: PrismaClient, userId: string, days: number) {
  return runAsSystem("a member's timezone", async () => {
    const timezone = await memberTimezone(prisma, userId);
    const lastDay = wallClock(new Date(), timezone).slice(0, 10);
    return zonedDateTime(firstDayOf(lastDay, days), timezone)!;
  });
}

/**
 * The member's own usage in every Space they belong to, or in the one `input.spaceId` names.
 * Days are cut in JavaScript and handed to the query as instants, so the database never needs
 * to know the member's timezone, whose name it may not recognise. `window.days` replaces the
 * range's length with the last that many days, today included.
 */
export function readUsageBreakdown(
  prisma: PrismaClient,
  actor: Pick<Actor, "userId">,
  input: UsageBreakdownInput,
  window?: { days: number },
): Promise<UsageBreakdown> {
  // Every statement below is limited to the member's own rows in Spaces they belong to.
  return runAsSystem("a member's usage across their Spaces", async () => {
    const memberships = await prisma.spaceMember.findMany({
      where: { userId: actor.userId, ...(input.spaceId ? { spaceId: input.spaceId } : {}) },
      select: { spaceId: true },
    });
    return breakdown(
      prisma,
      actor.userId,
      memberships.map((membership) => membership.spaceId),
      input,
      window?.days,
    );
  });
}

async function breakdown(
  prisma: PrismaClient,
  userId: string,
  spaceIds: string[],
  input: UsageBreakdownInput,
  windowDays?: number,
): Promise<UsageBreakdown> {
  const inSpaces = Prisma.sql`ANY(${spaceIds}::text[])`;
  const now = new Date();
  const timezone = await memberTimezone(prisma, userId);
  const localDay = (at: Date) => wallClock(at, timezone).slice(0, 10);
  const lastDay = localDay(now);

  const owned = Prisma.sql`u."spaceId" = ${inSpaces} AND u."userId" = ${userId} AND u."fundingSource" = 'customer'`;
  const selection = Prisma.sql`
    ${input.provider ? Prisma.sql`AND u.provider = ${input.provider}` : Prisma.empty}
    ${input.model ? Prisma.sql`AND u.model = ${input.model}` : Prisma.empty}
    ${input.botId ? Prisma.sql`AND u."botId" = ${input.botId}` : Prisma.empty}
  `;
  // A thread's calls include those of its subagent runs, which name their parent run.
  const threadJoins = input.threadId
    ? Prisma.sql`
        LEFT JOIN runs r_run
          ON r_run.id = u."runId" AND r_run."spaceId" = ${inSpaces} AND r_run."userId" = ${userId}
        LEFT JOIN runs r_parent
          ON r_parent.id = u."parentRunId" AND r_parent."spaceId" = ${inSpaces} AND r_parent."userId" = ${userId}
      `
    : Prisma.empty;
  const threadFilter = input.threadId
    ? Prisma.sql`AND COALESCE(r_run."threadId", r_parent."threadId") = ${input.threadId}`
    : Prisma.empty;

  let firstDay = lastDay;
  if (input.range === "all" && !windowDays) {
    const [first] = await prisma.$queryRaw<{ at: Date | null }[]>(Prisma.sql`
      SELECT MIN(u."createdAt") AS at FROM usage_records u
      ${threadJoins}
      WHERE ${owned} AND u."createdAt" <= ${now}::timestamp(3) ${selection} ${threadFilter}
    `);
    if (first?.at) firstDay = localDay(first.at);
  } else {
    firstDay = firstDayOf(
      lastDay,
      windowDays ?? RANGE_DAYS[input.range as keyof typeof RANGE_DAYS],
    );
  }
  const days: string[] = [];
  for (let day = firstDay; day <= lastDay; day = nextDay(day)) days.push(day);
  const dayStarts = days.map((day) => zonedDateTime(day, timezone)!.toISOString());
  const since =
    input.range === "all" && !windowDays
      ? Prisma.empty
      : Prisma.sql`AND u."createdAt" >= ${dayStarts[0]}::timestamp(3)`;

  const runs = Prisma.sql`COUNT(DISTINCT u."runId")::int AS runs`;
  const measures = Prisma.sql`
    SUM(u."modelCalls")::double precision AS "modelCalls",
    SUM(u."inputTokens") AS "inputTokens",
    BOOL_AND(u."inputComplete") AS "inputComplete",
    SUM(u."outputTokens") AS "outputTokens",
    BOOL_AND(u."outputComplete") AS "outputComplete",
    SUM(u."totalTokens") AS "totalTokens",
    BOOL_AND(u."totalComplete") AS "totalComplete",
    SUM(u."costUsd") AS "costUsd",
    BOOL_AND(u."costComplete") AS "costComplete"
  `;
  const largestFirst = Prisma.sql`COALESCE(t."totalTokens", 0) DESC, t."modelCalls" DESC`;

  // One statement reads one snapshot, and its single pass over the member's calls folds them
  // into one row per run, day, model and bot before every section sums those.
  const [row] = await prisma.$queryRaw<BreakdownRow[]>(Prisma.sql`
    WITH RECURSIVE calls AS (
      SELECT COALESCE(u."parentRunId", u."runId") AS "runId",
        width_bucket(u."createdAt", ${dayStarts}::timestamp(3)[]) AS day,
        u.provider, u.model, u."botId",
        COUNT(*) AS "modelCalls",
        SUM(u."inputTokens")::double precision AS "inputTokens",
        BOOL_AND(u."inputTokens" IS NOT NULL OR ${isMedia}) AS "inputComplete",
        SUM(u."outputTokens")::double precision AS "outputTokens",
        BOOL_AND(u."outputTokens" IS NOT NULL OR ${isMedia}) AS "outputComplete",
        SUM(u."totalTokens")::double precision AS "totalTokens",
        BOOL_AND(u."totalTokens" IS NOT NULL OR ${isMedia}) AS "totalComplete",
        SUM(u."costUsd")::double precision AS "costUsd",
        BOOL_AND(u."costUsd" IS NOT NULL OR ${isMedia}) AS "costComplete",
        COUNT(*) FILTER (WHERE u."costUsd" IS NULL) AS "unpricedCalls",
        SUM(u."cacheReadTokens")::double precision AS "cachedTokens",
        -- Rows from before cache reads were measured hold a zero and no total, so a zero counts
        -- as measured only where the row's total is; any other count was measured.
        BOOL_AND(COALESCE(u."cacheReadTokens" > 0 OR (u."cacheReadTokens" = 0 AND u."totalTokens" IS NOT NULL), false) OR ${isMedia}) AS "cachedComplete"
      FROM usage_records u
      ${threadJoins}
      WHERE ${owned} AND u."createdAt" <= ${now}::timestamp(3) ${since} ${threadFilter}
      GROUP BY 1, 2, 3, 4, 5
    ), selected AS (
      SELECT * FROM calls u WHERE true ${selection}
    ), by_run AS (
      SELECT u."runId", ${measures} FROM selected u GROUP BY 1
    ), chain AS (
      SELECT u."runId", r."routineId", r."delegatedFromRunId", 0 AS depth
      FROM by_run u
      JOIN runs r ON r.id = u."runId" AND r."spaceId" = ${inSpaces} AND r."userId" = ${userId}
      UNION ALL
      SELECT chain."runId", r."routineId", r."delegatedFromRunId", chain.depth + 1
      FROM chain
      JOIN runs r ON r.id = chain."delegatedFromRunId" AND r."spaceId" = ${inSpaces} AND r."userId" = ${userId}
      WHERE chain."routineId" IS NULL AND chain.depth < 16
    )
    SELECT
      (SELECT row_to_json(t) FROM (
        SELECT ${runs}, ${measures}, SUM(u."unpricedCalls")::int AS "unpricedCalls" FROM selected u
      ) t) AS totals,
      (SELECT COALESCE(json_agg(t ORDER BY ${largestFirst}), '[]') FROM (
        SELECT u.provider, u.model, ${runs}, ${measures},
          SUM(u."cachedTokens") AS "cachedTokens", BOOL_AND(u."cachedComplete") AS "cachedComplete"
        FROM selected u GROUP BY u.provider, u.model
      ) t) AS models,
      (SELECT COALESCE(json_agg(t), '[]') FROM (
        SELECT u.day, ${measures} FROM selected u GROUP BY u.day
      ) t) AS days,
      -- The selectors list everything used in the range, so any bot/model pair stays selectable.
      (SELECT COALESCE(json_agg(t ORDER BY ${largestFirst}), '[]') FROM (
        SELECT u."botId", COALESCE(b.name, bd.name) AS name, (b.id IS NULL) AS deleted, ${runs}, ${measures}
        FROM calls u
        LEFT JOIN bots b ON b.id = u."botId"
        LEFT JOIN bot_deletions bd ON bd.id = u."botId"
        WHERE u."botId" IS NOT NULL
        GROUP BY u."botId", b.id, b.name, bd.name
      ) t) AS bots,
      (SELECT COALESCE(json_agg(json_build_object('provider', t.provider, 'model', t.model) ORDER BY ${largestFirst}), '[]') FROM (
        SELECT u.provider, u.model, SUM(u."totalTokens") AS "totalTokens", SUM(u."modelCalls") AS "modelCalls"
        FROM calls u GROUP BY u.provider, u.model
      ) t) AS "modelOptions",
      (SELECT COALESCE(json_agg(t ORDER BY t."routineId" IS NULL, ${largestFirst}, t."routineId"), '[]') FROM (
        SELECT ro.id AS "routineId", ro.name, b.name AS "botName", COUNT(u."runId")::int AS runs, ${measures}
        FROM by_run u
        LEFT JOIN chain c ON c."runId" = u."runId" AND c."routineId" IS NOT NULL
        LEFT JOIN routines ro ON ro.id = c."routineId" AND ro."spaceId" = ${inSpaces}
        LEFT JOIN bots b ON b.id = ro."botId" AND b."spaceId" = ${inSpaces}
        GROUP BY ro.id, ro.name, b.name
      ) t) AS routines
  `);
  if (!row) throw new Error("usage breakdown returned no row");

  const totals = (() => {
    const raw = row.totals;
    if (!raw.modelCalls) {
      return {
        runs: 0,
        modelCalls: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        costUsd: 0,
      };
    }
    const known = totalsOf(raw);
    return {
      runs: raw.runs,
      ...known,
      unpricedCalls: raw.unpricedCalls ?? 0,
    };
  })();

  const measuredDays = new Map(row.days.map((point) => [days[point.day - 1], point]));
  const overTimeUnit =
    input.range === "all" && Date.parse(lastDay) - Date.parse(firstDay) > 60 * DAY_MS
      ? "month"
      : "day";
  const measured = new Map<string, Measures>();
  // Every day or month in the range gets a point, so quiet stretches show as gaps.
  for (const day of row.days.length > 0 ? days : []) {
    const date = overTimeUnit === "month" ? `${day.slice(0, 7)}-01` : day;
    measured.set(
      date,
      addMeasures(measured.get(date) ?? NO_USAGE, measuredDays.get(day) ?? NO_USAGE),
    );
  }
  const overTime = [...measured].map(([date, point]) => ({ date, ...totalsOf(point, 0) }));

  return {
    range: input.range,
    totals,
    modelOptions: row.modelOptions,
    models: row.models.map((model) => ({
      provider: model.provider,
      model: model.model,
      modelCalls: model.modelCalls ?? 0,
      ...knownFigures({
        ...measuredFigures(model),
        cachedTokens: { sum: model.cachedTokens, complete: model.cachedComplete },
      }),
    })),
    routines: row.routines.map((routine) => ({
      id: routine.routineId,
      name: routine.name,
      botName: routine.botName,
      runs: routine.runs,
      ...totalsOf(routine),
    })),
    overTimeUnit,
    overTime,
    bots: row.bots.map((bot) => ({
      id: bot.botId,
      name: bot.name,
      deleted: bot.deleted,
      runs: bot.runs,
      ...totalsOf(bot),
    })),
  };
}
