import { isVitestRuntime } from "@rakazo/core/node/test-runtime";
import { Prisma } from "./client.js";

/**
 * Every transaction takes row locks in this order, ids ascending within a table, so no two
 * transactions can each hold a row the other waits for.
 */
const LOCK_ORDER = [
  "spaces",
  "chat_groups",
  "threads",
  "runs",
  "bots",
  "computers",
  "user",
  "user_model_credentials",
  "secrets",
  "routines",
  "page_revision_requests",
] as const;

type RowLocks = Partial<
  Record<(typeof LOCK_ORDER)[number], string | readonly string[] | null | undefined>
>;

type Locker = (
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  table: Prisma.Sql,
  ids: string[],
  inSpace: Prisma.Sql,
) => Promise<Array<{ id: string }>>;

const MODES = {
  update: (tx, table, ids, inSpace) => tx.$queryRaw`
    SELECT id FROM ${table} WHERE id = ANY(${ids}::text[]) ${inSpace}
    ORDER BY id COLLATE "C" FOR UPDATE`,
  noKeyUpdate: (tx, table, ids, inSpace) => tx.$queryRaw`
    SELECT id FROM ${table} WHERE id = ANY(${ids}::text[]) ${inSpace}
    ORDER BY id COLLATE "C" FOR NO KEY UPDATE`,
  share: (tx, table, ids, inSpace) => tx.$queryRaw`
    SELECT id FROM ${table} WHERE id = ANY(${ids}::text[]) ${inSpace}
    ORDER BY id COLLATE "C" FOR SHARE`,
  keyShare: (tx, table, ids, inSpace) => tx.$queryRaw`
    SELECT id FROM ${table} WHERE id = ANY(${ids}::text[]) ${inSpace}
    ORDER BY id COLLATE "C" FOR KEY SHARE`,
} satisfies Record<string, Locker>;

type LockOptions = {
  /** `update` by default. `noKeyUpdate` still lets other rows reference the locked ones. */
  mode?: keyof typeof MODES;
  /** Locks only rows of this Space; the others are left out of the result. */
  spaceId?: string;
};

type Position = { rank: number; id: string };
type TakenLocks = { last: Position; held: Set<string> };

const takenByTransaction = new WeakMap<object, TakenLocks>();

/** Locks the named rows in the one shared order and returns the ids of those that exist. */
export async function lockRows(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  rows: RowLocks,
  { mode = "update", spaceId }: LockOptions = {},
): Promise<string[]> {
  const locked: string[] = [];
  for (const [rank, table] of LOCK_ORDER.entries()) {
    const value = rows[table];
    if (!value) continue;
    const ids = [...new Set(typeof value === "string" ? [value] : value)].sort();
    if (ids.length === 0) continue;
    if (isVitestRuntime()) recordInOrder(tx, rank, ids);
    const inSpace =
      spaceId === undefined
        ? Prisma.empty
        : Prisma.sql`AND ${Prisma.raw(table === "spaces" ? "id" : `"spaceId"`)} = ${spaceId}`;
    const found = await MODES[mode](tx, Prisma.raw(`"${table}"`), ids, inSpace);
    locked.push(...found.map((row) => row.id));
  }
  return locked;
}

/** The membership is keyed by the locked bot's Space and the acting user. */
export async function lockBotMember(
  tx: Prisma.TransactionClient,
  botId: string,
  userId: string,
  spaceId?: string,
) {
  await lockRows(tx, { bots: botId, user: userId }, { mode: "share" });
  const [member] = await tx.$queryRaw<Array<{ role: string; modelProvider: string | null }>>`
    SELECT sm.role, b."modelProvider" FROM space_members sm
    JOIN bots b ON b."spaceId" = sm."spaceId"
    JOIN "user" u ON u.id = sm."userId"
    WHERE b.id = ${botId} AND b."archivedAt" IS NULL AND sm."userId" = ${userId}
      AND (${spaceId ?? null}::text IS NULL OR sm."spaceId" = ${spaceId ?? null})
    FOR SHARE OF sm`;
  return member;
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
