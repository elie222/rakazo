import { ClientError } from "@rakazo/core";
import type { Prisma, PrismaClient } from "../database/client.js";
import { MICROS_PER_CENT } from "./model-credit-lots.js";
import { calendarMonthWindow } from "./plan-allowance.js";

function month(now: Date) {
  const { start, end } = calendarMonthWindow(now);
  return { gte: start, lt: end };
}

function charges(organizationId: string, now: Date) {
  return { organizationId, callId: { not: null }, createdAt: month(now) };
}

export class MemberBudgetPermissionError extends ClientError {
  constructor() {
    super("FORBIDDEN", "Only the owner can change this budget");
  }
}

class MemberBudgetExceededError extends ClientError {
  constructor() {
    super(
      "FORBIDDEN",
      "This charge exceeds your monthly organization credit budget",
      "MEMBER_BUDGET_EXCEEDED",
    );
  }
}

/** What the member's monthly budget leaves this month, in micros, or null without a budget. */
export async function memberBudgetRoomMicros(
  tx: Prisma.TransactionClient,
  organizationId: string,
  userId: string,
  now: Date,
): Promise<bigint | null> {
  const member = await tx.member.findUnique({
    where: { organizationId_userId: { organizationId, userId } },
    select: { monthlyCreditBudgetCents: true },
  });
  const cents = member?.monthlyCreditBudgetCents;
  if (cents == null) return null;
  const { _sum } = await tx.billingEntry.aggregate({
    where: { ...charges(organizationId, now), userId },
    _sum: { amountMicros: true },
  });
  return BigInt(cents) * MICROS_PER_CENT + (_sum.amountMicros ?? 0n);
}

/** The wallet lock serializes reservations, settlements and budget changes. */
export async function enforceMemberBudget(
  tx: Prisma.TransactionClient,
  organizationId: string,
  userId: string,
  amount: bigint,
  now: Date,
) {
  const room = await memberBudgetRoomMicros(tx, organizationId, userId, now);
  if (room !== null && amount > room) throw new MemberBudgetExceededError();
}

type Usage = {
  userId: string;
  calls: number;
  tokens: number;
  missingTokens: number;
  measuredUsd: number;
  estimatedUsd: number;
  unpriced: number;
};

export async function monthlyMemberUsage(
  db: PrismaClient,
  organizationId: string,
  now = new Date(),
) {
  const { gte, lt } = month(now);
  const [usage, credits] = await Promise.all([
    db.$queryRaw<Usage[]>`
      SELECT u."userId", count(*)::int AS calls,
        coalesce(sum(u."totalTokens"),0)::float8 AS tokens,
        count(*) FILTER (WHERE u."totalTokens" IS NULL)::int AS "missingTokens",
        coalesce(sum(u."costUsd") FILTER (WHERE measured),0) AS "measuredUsd",
        coalesce(sum(u."costUsd") FILTER (WHERE NOT measured),0) AS "estimatedUsd",
        count(*) FILTER (WHERE u."costUsd" IS NULL)::int AS unpriced
      FROM usage_records u JOIN spaces s ON s.id=u."spaceId"
      CROSS JOIN LATERAL (
        SELECT coalesce(u."costSource" IN (
          'provider-reported', 'deployment-tariff', 'free-endpoint', 'provider-rejection'
        ), false) AS measured
      ) c
      WHERE s."organizationId"=${organizationId} AND u."fundingSource"='customer'
        AND u."createdAt">=${gte} AND u."createdAt"<${lt}
      GROUP BY u."userId"`,
    db.billingEntry.groupBy({
      by: ["userId", "pending"],
      where: charges(organizationId, now),
      _sum: { amountMicros: true },
    }),
  ]);
  const costs = new Map(usage.map((row) => [row.userId, row]));
  const reserved = new Map<string, number>();
  const settled = new Map<string, number>();
  for (const row of credits)
    if (row.userId)
      (row.pending ? reserved : settled).set(
        row.userId,
        Number(-(row._sum.amountMicros ?? 0n)) / 1_000_000,
      );
  return (userId: string, budgetCents: number | null) => {
    const row = costs.get(userId);
    return {
      calls: row?.calls ?? 0,
      tokens: row?.tokens ?? 0,
      missingTokens: row?.missingTokens ?? 0,
      measuredUsd: row?.measuredUsd ?? 0,
      estimatedUsd: row?.estimatedUsd ?? 0,
      unpriced: row?.unpriced ?? 0,
      settledUsd: settled.get(userId) ?? 0,
      reservedUsd: reserved.get(userId) ?? 0,
      budgetCents,
    };
  };
}
