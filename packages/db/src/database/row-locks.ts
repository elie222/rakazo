import { isVitestRuntime } from "@rakazo/core/node/test-runtime";
import { Prisma } from "./client.js";

/**
 * Every transaction takes row locks in this order, keys ascending within a table, so no two
 * transactions can each hold a row the other waits for. Each table is locked by its key column.
 */
const LOCK_ORDER = [
  ["organization", "id"],
  ["user", "id"],
  ["spaces", "id"],
  ["mcp_servers", "id"],
  ["secrets", "id"],
  ["chat_groups", "id"],
  ["threads", "id"],
  ["runs", "id"],
  ["bots", "id"],
  ["user_model_credentials", "id"],
  ["routines", "id"],
  ["page_revision_requests", "id"],
  ["pages", "id"],
  ["taught_skills", "id"],
  ["agent_skills", "id"],
  ["computers", "id"],
  ["meeting_sessions", "id"],
  ["phone_calls", "id"],
  ["model_credit_accounts", "organizationId"],
  ["model_credit_entries", "id"],
  ["billing_accounts", "organizationId"],
] as const;

type RowLocks = Partial<
  Record<(typeof LOCK_ORDER)[number][0], string | readonly string[] | null | undefined>
>;

type Locker = (
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  rows: Prisma.Sql,
  key: Prisma.Sql,
  ids: string[],
  then: Prisma.Sql,
) => Promise<Array<{ id: string }>>;

const MODES = {
  update: (tx, rows, key, ids, then) => tx.$queryRaw`
    SELECT ${rows} ${key} = ANY(${ids}::text[])
    ORDER BY ${key} COLLATE "C" FOR UPDATE${then}`,
  noKeyUpdate: (tx, rows, key, ids, then) => tx.$queryRaw`
    SELECT ${rows} ${key} = ANY(${ids}::text[])
    ORDER BY ${key} COLLATE "C" FOR NO KEY UPDATE${then}`,
  share: (tx, rows, key, ids, then) => tx.$queryRaw`
    SELECT ${rows} ${key} = ANY(${ids}::text[])
    ORDER BY ${key} COLLATE "C" FOR SHARE${then}`,
  keyShare: (tx, rows, key, ids, then) => tx.$queryRaw`
    SELECT ${rows} ${key} = ANY(${ids}::text[])
    ORDER BY ${key} COLLATE "C" FOR KEY SHARE${then}`,
} satisfies Record<string, Locker>;

type LockOptions = {
  /** `update` by default. `noKeyUpdate` still lets other rows reference the locked ones. */
  mode?: keyof typeof MODES;
  /** Locks only rows of this Space; the others are left out of the result. */
  spaceId?: string;
  /** Leaves out rows another transaction holds, or fails at once, instead of waiting. */
  wait?: "skipLocked" | "noWait";
};

const WAITS = { skipLocked: Prisma.sql` SKIP LOCKED`, noWait: Prisma.sql` NOWAIT` };

type Position = { rank: number; id: string };
type TakenLocks = { last: Position; held: Set<string> };

const takenByTransaction = new WeakMap<object, TakenLocks>();

/** Locks the named rows in the one shared order and returns the ids of those that exist. */
export async function lockRows(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  rows: RowLocks,
  { mode = "update", spaceId, wait }: LockOptions = {},
): Promise<string[]> {
  const locked: string[] = [];
  for (const [rank, [table, key]] of LOCK_ORDER.entries()) {
    const value = rows[table];
    if (!value) continue;
    const ids = [...new Set(typeof value === "string" ? [value] : value)].sort();
    if (ids.length === 0) continue;
    if (isVitestRuntime()) recordInOrder(tx, rank, ids);
    const inSpace =
      spaceId === undefined
        ? Prisma.empty
        : Prisma.sql`${Prisma.raw(table === "spaces" ? "id" : `"spaceId"`)} = ${spaceId} AND`;
    const column = Prisma.raw(`"${key}"`);
    const rowsOf = Prisma.sql`${column} AS id FROM ${Prisma.raw(`"${table}"`)} WHERE ${inSpace}`;
    const found = await MODES[mode](tx, rowsOf, column, ids, wait ? WAITS[wait] : Prisma.empty);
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
  related: Pick<RowLocks, "secrets" | "runs"> = {},
) {
  await lockRows(tx, { ...related, bots: botId, user: userId }, { mode: "share" });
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
    const key = `${LOCK_ORDER[rank]?.[0]}:${id}`;
    if (taken.held.has(key)) continue;
    if (rank < taken.last.rank || (rank === taken.last.rank && id < taken.last.id)) {
      const last = `${LOCK_ORDER[taken.last.rank]?.[0]}:${taken.last.id}`;
      throw new Error(`Row lock ${key} taken after ${last}, against the order in row-locks.ts`);
    }
    taken.held.add(key);
    taken.last = { rank, id };
  }
  takenByTransaction.set(tx, taken);
}
