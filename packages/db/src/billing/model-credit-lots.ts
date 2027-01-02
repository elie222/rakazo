import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  JsonColumnMismatchError,
  readJsonColumn,
  reportJsonColumnOnce,
} from "../database/json-column.js";
import { Prisma } from "../generated/prisma/client.js";

type Tx = Prisma.TransactionClient;
export const MICROS_PER_CENT = 10_000n;
const CreditAllocations = z
  .array(z.looseObject({ lotId: z.string(), amountMicros: z.string().regex(/^-?\d+$/) }))
  .nullable();
type CreditAllocation = { lotId: string; amountMicros: string };

/** The lots a call drew from. Refunds are computed from them, so another shape is rejected. */
export function storedCreditAllocations(entry: {
  id: string;
  allocations: unknown;
}): CreditAllocation[] {
  return (
    readJsonColumn(
      CreditAllocations,
      entry.allocations,
      { table: "model_credit_entries", column: "allocations", id: entry.id },
      "reject",
    ) ?? []
  );
}
export const allocatedMicros = (allocations: CreditAllocation[]) =>
  allocations.reduce((sum, item) => sum + BigInt(item.amountMicros), 0n);
const positive = (amount: bigint) => (amount > 0n ? amount : 0n);

/**
 * Keep old-release writes and pre-lot balances usable during a rolling deployment.
 *
 * Returns the micros withheld: what released calls whose allocations cannot be read hold beyond
 * their cost. Which lots that came from is not known, so it is neither returned to a lot nor
 * spendable until the row is repaired. Pass it to `syncLotBalance`.
 */
export async function prepareCreditLots(
  tx: Tx,
  organizationId: string,
  now = new Date(),
): Promise<bigint> {
  const purchases = await tx.$queryRaw<
    Array<{ id: string; lotId: string | null; amountMicros: bigint; createdAt: Date }>
  >`
    SELECT e.id,l.id AS "lotId",e."amountMicros",e."createdAt"
    FROM model_credit_entries e LEFT JOIN model_credit_lots l ON l.id=e.id
    WHERE e."organizationId"=${organizationId} AND e.source LIKE 'purchase:%'
      AND ((l.id IS NULL AND e."amountMicros">0) OR l."amountMicros"<>e."amountMicros")
    ORDER BY e."createdAt",e.id`;
  for (const purchase of purchases) {
    if (purchase.lotId) await resizeCreditLot(tx, purchase.id, purchase.amountMicros);
    else
      await tx.modelCreditLot.create({
        data: {
          id: purchase.id,
          organizationId,
          amountMicros: purchase.amountMicros,
          availableMicros: purchase.amountMicros,
          createdAt: purchase.createdAt,
        },
      });
  }
  // Previous-release calls have already debited the wallet. Attach their funding before
  // reconciling the aggregate balance so a late release retains its original expiry.
  for (;;) {
    const calls = await tx.$queryRaw<
      Array<{ id: string; kind: string; amountMicros: bigint; createdAt: Date }>
    >`
      SELECT id,kind,"amountMicros","createdAt" FROM model_credit_entries
      WHERE "organizationId"=${organizationId} AND source LIKE 'call:%'
        AND allocations IS NULL AND "amountMicros"<0
      ORDER BY "createdAt",id LIMIT 100`;
    if (!calls.length) break;
    for (const call of calls) {
      const allocations = await allocateCreditLots(
        tx,
        organizationId,
        -call.amountMicros,
        call.createdAt,
        { createdBefore: call.createdAt, kind: call.kind },
      );
      await tx.billingEntry.update({
        where: { id: call.id },
        data: { allocations, fundedMicros: allocatedMicros(allocations) },
      });
    }
  }
  // The previous API can also settle a hold after the new API classified it.
  // Return excess allocations without crediting the wallet a second time.
  const released = await tx.$queryRaw<
    Array<{
      id: string;
      amountMicros: bigint;
      allocations: unknown;
      fundedMicros: bigint;
    }>
  >`
    SELECT id,"amountMicros",allocations,"fundedMicros" FROM model_credit_entries
    WHERE "organizationId"=${organizationId} AND source LIKE 'call:%'
      AND "fundedMicros">GREATEST(-"amountMicros",0)`;
  let withheldMicros = 0n;
  for (const call of released) {
    const excess = call.fundedMicros - positive(-call.amountMicros);
    let stored: CreditAllocation[];
    try {
      stored = storedCreditAllocations(call);
    } catch (error) {
      if (!(error instanceof JsonColumnMismatchError)) throw error;
      // One unreadable row must not stop the organisation's calls and purchases. The row is left
      // as it is, so it is found again on every pass until someone repairs it.
      reportJsonColumnOnce(
        "Credit allocations cannot be read; their excess is withheld",
        error.row,
      );
      withheldMicros += excess;
      continue;
    }
    const allocations = await returnCreditLots(tx, stored, excess, now);
    await tx.billingEntry.update({
      where: { id: call.id },
      data: { allocations, fundedMicros: allocatedMicros(allocations) },
    });
  }
  await syncLotBalance(tx, organizationId, withheldMicros);
  return withheldMicros;
}

/**
 * `withheldMicros` is what `prepareCreditLots` returned in this transaction: no lot is minted for
 * it. A balance no lot holds is minted as lasting credit, or with `restoredExpiresAt` when it is
 * a restored grant's.
 */
export async function syncLotBalance(
  tx: Tx,
  organizationId: string,
  withheldMicros: bigint,
  restoredExpiresAt?: Date | null,
) {
  const account = await tx.modelCreditAccount.findUniqueOrThrow({ where: { organizationId } });
  const total = await tx.modelCreditLot.aggregate({
    where: { organizationId, availableMicros: { gt: 0n } },
    _sum: { availableMicros: true },
  });
  const difference =
    positive(account.balanceMicros - withheldMicros) - (total._sum.availableMicros ?? 0n);
  if (difference > 0n)
    await tx.modelCreditLot.create({
      data: {
        id: `${restoredExpiresAt === undefined ? "legacy" : "restored"}:${randomUUID()}`,
        organizationId,
        amountMicros: difference,
        availableMicros: difference,
        expiresAt: restoredExpiresAt,
      },
    });
  else if (difference < 0n)
    await coverDisputeDebt(
      tx,
      organizationId,
      await allocateCreditLots(tx, organizationId, -difference, undefined),
    );
}

/**
 * A dispute on spent credits leaves a debt that later grants repay. Remembering which lots repaid
 * it lets a won dispute give the value back to them, each with its own expiry.
 */
async function coverDisputeDebt(tx: Tx, organizationId: string, repaid: CreditAllocation[]) {
  const purchases = await tx.$queryRaw<
    Array<{ id: string; allocations: unknown; owedMicros: bigint }>
  >`
    SELECT e.id,e.allocations,l."usedMicros"+l."expiredMicros"-l."amountMicros" AS "owedMicros"
    FROM model_credit_entries e JOIN model_credit_lots l ON l.id=e.id
    WHERE e."organizationId"=${organizationId} AND e.source LIKE 'purchase:%'
      AND e."disputedMicros">0 AND l."usedMicros"+l."expiredMicros">l."amountMicros"
    ORDER BY e."createdAt",e.id`;
  const remaining = repaid.map((allocation) => ({ ...allocation }));
  for (const purchase of purchases) {
    let stored: CreditAllocation[];
    try {
      stored = storedCreditAllocations(purchase);
    } catch (error) {
      if (!(error instanceof JsonColumnMismatchError)) throw error;
      reportJsonColumnOnce(
        "Dispute allocations cannot be read; later repayment is not linked",
        error.row,
      );
      continue;
    }
    let gap = purchase.owedMicros - allocatedMicros(stored);
    const taken: CreditAllocation[] = [];
    for (const allocation of remaining) {
      if (gap <= 0n) break;
      const held = BigInt(allocation.amountMicros);
      // biome-ignore lint/complexity/useMathMinMax: Math.min does not take bigints.
      const used = held < gap ? held : gap;
      if (used === 0n) continue;
      taken.push({ lotId: allocation.lotId, amountMicros: used.toString() });
      allocation.amountMicros = (held - used).toString();
      gap -= used;
    }
    if (taken.length)
      await tx.billingEntry.update({
        where: { id: purchase.id },
        data: { allocations: [...stored, ...taken] },
      });
  }
}

export async function createCreditGrantLot(
  tx: Tx,
  grant: {
    id: string;
    organizationId: string;
    amountMicros: bigint;
    userId?: string;
    expiresAt?: Date;
  },
) {
  await tx.billingEntry.create({
    data: {
      id: grant.id,
      source: grant.id,
      organizationId: grant.organizationId,
      ...(grant.userId ? { userId: grant.userId } : {}),
      amountMicros: grant.amountMicros,
    },
  });
  await tx.modelCreditLot.create({
    data: {
      id: grant.id,
      organizationId: grant.organizationId,
      amountMicros: grant.amountMicros,
      availableMicros: grant.amountMicros,
      ...(grant.expiresAt ? { expiresAt: grant.expiresAt } : {}),
    },
  });
  await tx.modelCreditAccount.update({
    where: { organizationId: grant.organizationId },
    data: { balanceMicros: { increment: grant.amountMicros } },
  });
}

export async function resizeCreditLot(tx: Tx, id: string, amountMicros: bigint, expiresAt?: Date) {
  const lot = await tx.modelCreditLot.findUniqueOrThrow({ where: { id } });
  if (lot.expiresAt && expiresAt && lot.expiresAt.getTime() !== expiresAt.getTime())
    throw new Error("Credit service period changed");
  if (
    amountMicros === lot.amountMicros &&
    (!expiresAt || lot.expiresAt?.getTime() === expiresAt.getTime())
  )
    return;
  const expiredMicros =
    amountMicros < lot.amountMicros
      ? positive(lot.expiredMicros + amountMicros - lot.amountMicros)
      : lot.expiredMicros;
  const availableMicros = positive(amountMicros - lot.usedMicros - expiredMicros);
  await tx.modelCreditLot.update({
    where: { id },
    data: { amountMicros, availableMicros, expiredMicros, ...(expiresAt ? { expiresAt } : {}) },
  });
  if (expiredMicros !== lot.expiredMicros)
    await setExpiredCredits(tx, id, lot.organizationId, expiredMicros);
}

async function setExpiredCredits(
  tx: Tx,
  lotId: string,
  organizationId: string,
  expiredMicros: bigint,
) {
  const source = `expiry:${lotId}`;
  const existing = await tx.billingEntry.findUnique({ where: { source } });
  const amountMicros = -expiredMicros;
  const delta = amountMicros - (existing?.amountMicros ?? 0n);
  if (delta === 0n) return;
  await tx.billingEntry.upsert({
    where: { source },
    create: { source, organizationId, amountMicros },
    update: { amountMicros },
  });
  await tx.modelCreditAccount.update({
    where: { organizationId },
    data: { balanceMicros: { increment: delta } },
  });
}

export async function expireCreditLots(tx: Tx, organizationId: string, now: Date) {
  const lots = await tx.modelCreditLot.findMany({
    where: { organizationId, expiresAt: { lte: now }, availableMicros: { gt: 0n } },
  });
  for (const lot of lots) {
    const expiredMicros = lot.expiredMicros + lot.availableMicros;
    await tx.modelCreditLot.update({
      where: { id: lot.id },
      data: { availableMicros: 0n, expiredMicros },
    });
    await setExpiredCredits(tx, lot.id, lot.organizationId, expiredMicros);
  }
}

const INCLUDED_LOT_PREFIXES = ["plan:", "grant:"] as const;

const INCLUDED_LOTS = {
  OR: INCLUDED_LOT_PREFIXES.map((prefix) => ({ id: { startsWith: prefix } })),
} satisfies Prisma.ModelCreditLotWhereInput;

export const INCLUDED_LOT_ID_SQL = (lotId: Prisma.Sql) =>
  Prisma.sql`(${Prisma.join(
    INCLUDED_LOT_PREFIXES.map((prefix) => Prisma.sql`${lotId} LIKE ${`${prefix}%`}`),
    " OR ",
  )})`;

export async function eligibleLotTotals(tx: Tx, organizationId: string, kind: string, now: Date) {
  const [row] = await tx.$queryRaw<[{ excluded: bigint; bought: bigint }]>`
    SELECT COALESCE(SUM("availableMicros") FILTER (WHERE NOT eligible), 0)::bigint AS excluded,
      COALESCE(SUM("availableMicros") FILTER (
        WHERE eligible AND NOT ${INCLUDED_LOT_ID_SQL(Prisma.sql`id`)}
      ), 0)::bigint AS bought
    FROM (
      SELECT id, "availableMicros", cardinality("allowedKinds") = 0 OR ${kind} = ANY("allowedKinds") AS eligible
      FROM model_credit_lots
      WHERE "organizationId"=${organizationId} AND "availableMicros" > 0
        AND ("expiresAt" IS NULL OR "expiresAt" > ${now})
    ) AS lots`;
  return row;
}

/**
 * Spend expiring credits first, preserving purchased top-ups. Undefined time also covers legacy
 * debits. `funding` draws only on included or only on bought credits.
 */
export async function allocateCreditLots(
  tx: Tx,
  organizationId: string,
  amount: bigint,
  now: Date | undefined,
  {
    createdBefore,
    funding,
    kind,
  }: { createdBefore?: Date; funding?: "included" | "bought"; kind?: string } = {},
): Promise<CreditAllocation[]> {
  const allocations: CreditAllocation[] = [];
  while (amount > 0n) {
    const lots = await tx.modelCreditLot.findMany({
      where: {
        organizationId,
        availableMicros: { gt: 0n },
        ...(createdBefore ? { createdAt: { lte: createdBefore } } : {}),
        ...(now ? { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] } : {}),
        AND: [
          ...(funding === "included" ? [INCLUDED_LOTS] : []),
          {
            OR: [
              { allowedKinds: { isEmpty: true } },
              ...(kind ? [{ allowedKinds: { has: kind } }] : []),
            ],
          },
        ],
        ...(funding === "bought" ? { NOT: INCLUDED_LOTS } : {}),
      },
      orderBy: [{ expiresAt: { sort: "asc", nulls: "last" } }, { createdAt: "asc" }, { id: "asc" }],
      take: 32,
    });
    if (!lots.length) break;
    // Fully consumed lots leave the query, so each batch advances under the wallet lock.
    for (const lot of lots) {
      if (amount === 0n) break;
      const used = amount < lot.availableMicros ? amount : lot.availableMicros;
      await tx.modelCreditLot.update({
        where: { id: lot.id },
        data: { availableMicros: { decrement: used }, usedMicros: { increment: used } },
      });
      allocations.push({ lotId: lot.id, amountMicros: used.toString() });
      amount -= used;
    }
  }
  return allocations;
}

export async function allocateKindCreditLots(
  tx: Tx,
  organizationId: string,
  amountMicros: bigint,
  now: Date,
  kind: string,
  includedRoom: bigint | null | undefined,
): Promise<CreditAllocation[]> {
  if (includedRoom == null)
    return allocateCreditLots(tx, organizationId, amountMicros, now, { kind });
  const included = await allocateCreditLots(
    tx,
    organizationId,
    includedRoom < amountMicros ? includedRoom : amountMicros,
    now,
    { kind, funding: "included" },
  );
  const rest = amountMicros - allocatedMicros(included);
  return [
    ...included,
    ...(await allocateCreditLots(tx, organizationId, rest, now, { kind, funding: "bought" })),
  ];
}

export async function returnCreditLots(
  tx: Tx,
  allocations: CreditAllocation[],
  amount: bigint,
  now: Date,
) {
  const next = allocations.map((allocation) => ({ ...allocation }));
  for (let i = next.length - 1; i >= 0 && amount > 0n; i--) {
    const allocation = next[i]!;
    const held = BigInt(allocation.amountMicros);
    const returned = amount < held ? amount : held;
    const lot = await tx.modelCreditLot.findUniqueOrThrow({ where: { id: allocation.lotId } });
    const usedMicros = lot.usedMicros - returned;
    let expiredMicros = lot.expiredMicros;
    let availableMicros = positive(lot.amountMicros - usedMicros - expiredMicros);
    if (lot.expiresAt && lot.expiresAt <= now) {
      expiredMicros += availableMicros;
      availableMicros = 0n;
    }
    await tx.modelCreditLot.update({
      where: { id: lot.id },
      data: { usedMicros, availableMicros, expiredMicros },
    });
    if (expiredMicros !== lot.expiredMicros)
      await setExpiredCredits(tx, lot.id, lot.organizationId, expiredMicros);
    const owedBefore = positive(lot.usedMicros + lot.expiredMicros - lot.amountMicros);
    const repaid = owedBefore - positive(usedMicros + expiredMicros - lot.amountMicros);
    if (repaid > 0n) await returnDisputeRepayment(tx, lot.id, repaid, now);
    allocation.amountMicros = (held - returned).toString();
    amount -= returned;
  }
  return next.filter((allocation) => BigInt(allocation.amountMicros) > 0n);
}

/**
 * Value returned to a disputed purchase's lot pays down its debt instead of being spendable, so
 * the lots that had repaid that much of the debt get it back, each keeping its own expiry.
 */
async function returnDisputeRepayment(tx: Tx, lotId: string, amount: bigint, now: Date) {
  const purchase = await tx.billingEntry.findUnique({ where: { id: lotId } });
  if (!purchase?.source.startsWith("purchase:")) return;
  let stored: CreditAllocation[];
  try {
    stored = storedCreditAllocations(purchase);
  } catch (error) {
    if (!(error instanceof JsonColumnMismatchError)) throw error;
    reportJsonColumnOnce(
      "Dispute allocations cannot be read; repayment is not returned",
      error.row,
    );
    return;
  }
  const storedMicros = allocatedMicros(stored);
  const remaining = await returnCreditLots(tx, stored, amount, now);
  if (allocatedMicros(remaining) !== storedMicros)
    await tx.billingEntry.update({
      where: { id: purchase.id },
      data: { allocations: remaining },
    });
}
