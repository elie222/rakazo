import { isVitestRuntime } from "@rakazo/core/node/test-runtime";
import { Prisma } from "./client.js";

/**
 * Every transaction takes row locks in this order, ids ascending within a table, so no two
 * transactions can each hold a row the other waits for.
 */
const LOCK_ORDER = ["spaces", "chat_groups", "threads", "runs", "bots", "computers"] as const;

type RowLocks = Partial<
  Record<(typeof LOCK_ORDER)[number], string | readonly string[] | null | undefined>
>;

type Position = { rank: number; id: string };
type TakenLocks = { last: Position; held: Set<string> };

const takenByTransaction = new WeakMap<object, TakenLocks>();

/** Locks the named rows `FOR UPDATE` in the one shared order. */
export async function lockRows(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  rows: RowLocks,
): Promise<void> {
  for (const [rank, table] of LOCK_ORDER.entries()) {
    const value = rows[table];
    if (!value) continue;
    const ids = [...new Set(typeof value === "string" ? [value] : value)].sort();
    if (ids.length === 0) continue;
    if (isVitestRuntime()) recordInOrder(tx, rank, ids);
    await tx.$queryRaw`
      SELECT id FROM ${Prisma.raw(table)} WHERE id = ANY(${ids}::text[])
      ORDER BY id COLLATE "C" FOR UPDATE`;
  }
}

/** Under test, a lock that sorts before one this transaction already took fails the test. */
function recordInOrder(tx: object, rank: number, ids: string[]) {
  const taken = takenByTransaction.get(tx) ?? { last: { rank: -1, id: "" }, held: new Set() };
  for (const id of ids) {
    const key = `${LOCK_ORDER[rank]}:${id}`;
    if (taken.held.has(key)) continue;
    if (rank < taken.last.rank || (rank === taken.last.rank && id < taken.last.id)) {
      const last = `${LOCK_ORDER[taken.last.rank]}:${taken.last.id}`;
      throw new Error(`Row lock ${key} taken after ${last}, against the order in row-locks.ts`);
    }
    taken.held.add(key);
    taken.last = { rank, id };
  }
  takenByTransaction.set(tx, taken);
}
