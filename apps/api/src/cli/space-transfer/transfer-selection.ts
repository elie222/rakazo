import { createHash } from "node:crypto";
import type { PoolClient } from "@autobots/db";
import type { CopiedTable, Scope } from "./transfer-tables.js";
import {
  isSkipped,
  REFERENCE_TARGETS,
  SOFT_REFERENCES,
  selector,
  TABLE_PLANS,
  unplannedTables,
} from "./transfer-tables.js";

export type Row = Record<string, unknown>;

export type TableInfo = {
  name: string;
  columns: Array<{ name: string; type: string; nullable: boolean }>;
  primaryKey: string[];
};

export type ForeignKey = {
  name: string;
  table: string;
  columns: string[];
  references: string;
  referencedColumns: string[];
};

export type Catalog = { tables: Map<string, TableInfo>; foreignKeys: ForeignKey[] };

/** Who moves: the Spaces, their members and the organizations that own them. */
export type TransferScope = { spaceIds: string[]; userIds: string[]; organizationIds: string[] };

export class TransferError extends Error {}

export const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

type JsonWithRaw = { rawJSON(text: string): unknown; isRawJSON(value: unknown): boolean };

/**
 * Parses a row keeping each number's exact text, so values outside a double's range, or written
 * as `1.0`, are written back unchanged.
 */
export function parseRow(text: string): Row {
  return JSON.parse(text, (_key, value, context?: { source?: string }) =>
    typeof value === "number" && context?.source !== undefined
      ? (JSON as unknown as JsonWithRaw).rawJSON(context.source)
      : value,
  ) as Row;
}

/** A number read from a row parsed by `parseRow`. */
export function rowNumber(value: unknown): number {
  const raw = (JSON as unknown as JsonWithRaw).isRawJSON(value)
    ? (value as { rawJSON: string }).rawJSON
    : value;
  return Number(raw);
}

export async function readCatalog(client: PoolClient): Promise<Catalog> {
  const { rows: columns } = await client.query<{
    table: string;
    column: string;
    type: string;
    nullable: boolean;
  }>(
    `SELECT c.relname AS table, a.attname AS column, format_type(a.atttypid, a.atttypmod) AS type,
            NOT a.attnotnull AS nullable
       FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
        AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY c.relname, a.attnum`,
  );
  const { rows: keys } = await client.query<{ table: string; columns: string[] }>(
    `SELECT c.relname AS table,
            array(SELECT a.attname::text FROM unnest(i.indkey) WITH ORDINALITY k(n, o)
                    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.n
                   ORDER BY k.o) AS columns
       FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid
      WHERE i.indisprimary AND c.relnamespace = 'public'::regnamespace`,
  );
  const { rows: foreignKeys } = await client.query<ForeignKey>(
    `SELECT con.conname AS name, child.relname AS table, parent.relname AS references,
            array(SELECT a.attname::text FROM unnest(con.conkey) WITH ORDINALITY k(n, o)
                    JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.n
                   ORDER BY k.o) AS columns,
            array(SELECT a.attname::text FROM unnest(con.confkey) WITH ORDINALITY k(n, o)
                    JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.n
                   ORDER BY k.o) AS "referencedColumns"
       FROM pg_constraint con
       JOIN pg_class child ON child.oid = con.conrelid
       JOIN pg_class parent ON parent.oid = con.confrelid
      WHERE con.contype = 'f' AND con.connamespace = 'public'::regnamespace
      ORDER BY con.conname`,
  );
  const tables = new Map<string, TableInfo>();
  for (const row of columns) {
    const table = tables.get(row.table) ?? { name: row.table, columns: [], primaryKey: [] };
    table.columns.push({ name: row.column, type: row.type, nullable: row.nullable });
    tables.set(row.table, table);
  }
  for (const key of keys) {
    const table = tables.get(key.table);
    if (table) table.primaryKey = key.columns;
  }
  const unplanned = unplannedTables([...tables.keys()]);
  if (unplanned.length)
    throw new TransferError(
      `No transfer plan for ${unplanned.join(", ")}: add each to apps/api/src/cli/space-transfer/transfer-tables.ts`,
    );
  const missing = Object.entries(TABLE_PLANS)
    .filter(([name, plan]) => !tables.has(name) && !(isSkipped(plan) && plan.optional))
    .map(([name]) => name);
  if (missing.length)
    throw new TransferError(`Planned tables missing from the database: ${missing.join(", ")}`);
  for (const [name, table] of tables)
    if (!isSkipped(TABLE_PLANS[name]!) && !table.primaryKey.length)
      throw new TransferError(`${name} has no primary key to page through`);
  return { tables, foreignKeys };
}

/** A hash of the applied migrations: both installs must run the same schema. */
export async function schemaFingerprint(client: PoolClient): Promise<string> {
  const { rows } = await client.query<{ name: string; checksum: string }>(
    `SELECT migration_name AS name, checksum FROM _prisma_migrations
      WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name`,
  );
  return createHash("sha256")
    .update(rows.map((row) => `${row.name} ${row.checksum}`).join("\n"))
    .digest("hex");
}

/** Members are everyone in the Spaces; organizations are the Spaces' own. */
export async function resolveScope(client: PoolClient, spaceIds: string[]): Promise<TransferScope> {
  const unique = [...new Set(spaceIds)].sort();
  const { rows: spaces } = await client.query<{
    id: string;
    organizationId: string;
    deletingAt: Date | null;
  }>(`SELECT id, "organizationId", "deletingAt" FROM spaces WHERE id = ANY($1)`, [unique]);
  const missing = unique.filter((id) => !spaces.some((space) => space.id === id));
  if (missing.length) throw new TransferError(`No Space with id ${missing.join(", ")}`);
  const deleting = spaces.filter((space) => space.deletingAt);
  if (deleting.length)
    throw new TransferError(
      `Space ${deleting.map((space) => space.id).join(", ")} is being deleted`,
    );
  const organizationIds = [...new Set(spaces.map((space) => space.organizationId))].sort();
  const { rows: defaults } = await client.query<{ id: string }>(
    `SELECT id FROM spaces WHERE "organizationId" = ANY($1) AND "isDefault" AND NOT (id = ANY($2))`,
    [organizationIds, unique],
  );
  if (defaults.length)
    throw new TransferError(
      `Add the organization's default Space ${defaults.map((space) => space.id).join(", ")}: an organization needs its default Space`,
    );
  // An organization member in none of its Spaces still belongs to the organization that moves.
  const { rows: members } = await client.query<{ userId: string }>(
    `SELECT "userId" FROM space_members WHERE "spaceId" = ANY($1)
     UNION SELECT "userId" FROM member WHERE "organizationId" = ANY($2)
     ORDER BY "userId"`,
    [unique, organizationIds],
  );
  return { spaceIds: unique, userIds: members.map((row) => row.userId), organizationIds };
}

/**
 * The tables in the order rows are read: tables other rows point at by reference come last, once
 * every reference to them is known.
 */
export function copiedTables(): Array<[string, CopiedTable]> {
  const copied = Object.entries(TABLE_PLANS).filter(
    (entry): entry is [string, CopiedTable] => !isSkipped(entry[1]),
  );
  const last = REFERENCE_TARGETS as readonly string[];
  return [
    ...copied.filter(([name]) => !last.includes(name)),
    ...last.map((name) => copied.find(([table]) => table === name)!),
  ];
}

const BATCH = 500;

/** The four selector parameters, each typed even where a condition does not use it. */
export type SelectorParams = [string[], string[], string[], string[]];
const TYPED_PARAMS = `WITH transfer_params AS (SELECT $1::text[] AS transfer_spaces, $2::text[] AS transfer_users,
  $3::text[] AS transfer_organizations, $4::text[] AS transfer_referenced)`;

/** Rows matching a condition, as Postgres renders them, paged by primary key. */
export async function* tableRows(
  client: PoolClient,
  table: TableInfo,
  where: string,
  params: SelectorParams,
  lock = false,
): AsyncGenerator<string[]> {
  const big = table.columns.filter((column) => column.type === "bigint");
  // Bigints travel as text, so no reader rounds them to a double.
  const overrides = big.length
    ? ` || jsonb_build_object(${big.map((column) => `'${column.name}', src_row.${quote(column.name)}::text`).join(", ")})`
    : "";
  const key = table.primaryKey.map((name) => `src_row.${quote(name)}`).join(", ");
  const types = table.primaryKey.map(
    (name) => table.columns.find((column) => column.name === name)!.type,
  );
  let after: unknown[] | null = null;
  for (;;) {
    const cursor: string = after
      ? ` AND (${key}) > (${types.map((type, index) => `$${params.length + index + 1}::${type}`).join(", ")})`
      : "";
    const { rows }: { rows: Array<{ row: string; key: unknown[] }> } = await client.query(
      `${TYPED_PARAMS}
       SELECT (to_jsonb(src_row)${overrides})::text AS row,
              ARRAY[${table.primaryKey.map((name) => `src_row.${quote(name)}::text`).join(", ")}] AS key
         FROM transfer_params, ${quote(table.name)} src_row
        WHERE (${where})${cursor}
        ORDER BY ${key} LIMIT ${BATCH}${lock ? " FOR UPDATE OF src_row" : ""}`,
      after ? [...params, ...after] : params,
    );
    if (!rows.length) return;
    yield rows.map((row) => row.row);
    if (rows.length < BATCH) return;
    after = rows.at(-1)!.key;
  }
}

/** A column named for a user id; one without a foreign key may still name someone. */
const USER_ID = /^(userId|\w+UserId)$/;

export type SelectedBatch = { table: TableInfo; plan: CopiedTable; texts: string[]; rows: Row[] };

/**
 * Every row that moves, table by table. Rows elsewhere that moving rows point at (the user who
 * wrote a page, a credential's secret) come along, so nothing that moves points at nothing.
 */
export async function* selectRows(
  client: PoolClient,
  catalog: Catalog,
  scope: TransferScope,
  scopes?: readonly Scope[],
  lock = false,
): AsyncGenerator<SelectedBatch> {
  const referenced = new Map<string, Set<string>>(
    REFERENCE_TARGETS.map((name) => [name, new Set()]),
  );
  const keyed = new Set(
    catalog.foreignKeys.flatMap((key) => key.columns.map((column) => `${key.table}.${column}`)),
  );
  const hasForeignKey = (table: string, column: string) => keyed.has(`${table}.${column}`);
  const references = [
    ...catalog.foreignKeys
      .filter((key) => referenced.has(key.references) && key.columns.length === 1)
      .map((key) => ({ table: key.table, column: key.columns[0]!, target: key.references })),
    ...SOFT_REFERENCES,
    ...[...catalog.tables.values()].flatMap((table) =>
      table.columns
        .filter((column) => USER_ID.test(column.name) && !hasForeignKey(table.name, column.name))
        .map((column) => ({ table: table.name, column: column.name, target: "user" })),
    ),
  ];
  for (const [name, plan] of copiedTables()) {
    const where = selector(plan, scopes);
    if (!where) continue;
    const table = catalog.tables.get(name)!;
    const params: SelectorParams = [
      scope.spaceIds,
      scope.userIds,
      scope.organizationIds,
      [...(referenced.get(name) ?? [])].sort(),
    ];
    const own = references.filter((reference) => reference.table === name);
    for await (const texts of tableRows(client, table, where, params, lock)) {
      const rows = texts.map(parseRow);
      for (const row of rows)
        for (const reference of own) {
          const value = row[reference.column];
          if (typeof value === "string") referenced.get(reference.target)!.add(value);
        }
      yield { table, plan, texts, rows };
    }
  }
}

/** Hashes the rows that move as the source holds them, before any value is sealed again. */
export class SelectionDigest {
  private readonly hash = createHash("sha256");
  add(table: string, texts: readonly string[]) {
    for (const text of texts) this.hash.update(`${table}\n${text}\n`);
  }
  addObject(key: string) {
    this.hash.update(`object\n${key}\n`);
  }
  digest() {
    return this.hash.digest("hex");
  }
}
