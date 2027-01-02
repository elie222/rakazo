import type { ObjectStorage } from "@rakazo/adapter-kit";
import type { Pool, PoolClient } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { assertNoWorkInFlight, holdOpen } from "./transfer-export.js";
import { artifactObjectKey, TransferFiles } from "./transfer-files.js";
import { leavingRows, organizationsLeaving, receiptDigest } from "./transfer-receipt.js";
import type { Catalog, SelectorParams } from "./transfer-selection.js";
import {
  quote,
  readCatalog,
  resolveScope,
  TransferError,
  tableRows,
} from "./transfer-selection.js";
import { SOFT_REFERENCES, TABLE_PLANS } from "./transfer-tables.js";

const held = (table: string) => quote(`space_transfer_${table}`);

/**
 * Rows outside what is being deleted that point at a row being deleted. Deleting would leave them
 * pointing at nothing, or delete them unseen by cascade, so any of them stops the deletion.
 */
async function referencesFromOutside(client: PoolClient, catalog: Catalog, tables: Set<string>) {
  const outside: string[] = [];
  const soft = SOFT_REFERENCES.map(({ table, column, target }) => ({
    table,
    columns: [column],
    references: target,
    referencedColumns: ["id"],
  }));
  for (const key of [...catalog.foreignKeys, ...soft]) {
    if (!tables.has(key.references)) continue;
    const match = key.columns
      .map((column, index) => `c.${quote(column)} = d.${quote(key.referencedColumns[index]!)}`)
      .join(" AND ");
    const child = catalog.tables.get(key.table)!;
    const same = child.primaryKey
      .map((column) => `h.${quote(column)} = c.${quote(column)}`)
      .join(" AND ");
    const { rows } = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM ${quote(key.table)} c JOIN ${held(key.references)} d ON ${match}
        ${tables.has(key.table) ? `WHERE NOT EXISTS (SELECT 1 FROM ${held(key.table)} h WHERE ${same})` : ""}`,
    );
    if (rows[0]!.count !== "0")
      outside.push(`${key.table} (${key.columns.join(", ")}): ${rows[0]!.count}`);
  }
  return outside;
}

/**
 * Removes moved Spaces from the source once the destination holds them. Only database rows and
 * stored files go: nothing is called at a provider, so computers and connected accounts the
 * destination now uses keep working. The rows must still be exactly what was exported, which the
 * import's receipt proves. Members' accounts and their own settings stay.
 */
export async function deleteSource(input: {
  pool: Pool;
  spaceIds: string[];
  receipt: string;
  confirm: boolean;
  storage: ObjectStorage | undefined;
  dataDir: string;
  log: (line: string) => void;
}) {
  const client = await input.pool.connect();
  let files: string[] = [];
  let homes: string[] = [];
  const counts: Record<string, number> = {};
  const tables = new Set<string>();
  const hold = async (table: string, texts: readonly string[]) => {
    if (!texts.length) return;
    if (!tables.has(table)) {
      await client.query(`CREATE TEMP TABLE ${held(table)} (LIKE ${quote(table)}) ON COMMIT DROP`);
      tables.add(table);
    }
    await client.query(
      `INSERT INTO ${held(table)} SELECT * FROM json_populate_recordset(NULL::${quote(table)}, $1::json)`,
      [`[${texts.join(",")}]`],
    );
    counts[table] = (counts[table] ?? 0) + texts.length;
  };
  try {
    // Each statement sees what is committed by then, and every row read is locked until the end,
    // so nothing can point at a leaving row after the check below without waiting for the delete.
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    await holdOpen(client);
    await client.query(`SELECT id FROM spaces WHERE id = ANY($1) FOR UPDATE`, [input.spaceIds]);
    const catalog = await readCatalog(client);
    const scope = await resolveScope(client, input.spaceIds);
    await assertNoWorkInFlight(client, scope);
    const { leaving } = await organizationsLeaving(client, catalog, scope);
    const scanned = await receiptDigest(
      leavingRows(client, catalog, scope, leaving, true),
      new TransferFiles(input.dataDir),
      input.storage,
      (batch) => hold(batch.table.name, batch.texts),
    );
    if (scanned.receipt !== input.receipt)
      throw new TransferError(
        "These Spaces changed since they were exported, or the receipt is for another export: nothing was deleted",
      );
    const params: SelectorParams = [scope.spaceIds, scope.userIds, leaving, []];
    const leavingFiles = new Set<string>();
    for (const [name, table] of catalog.tables) {
      const { leaves } = TABLE_PLANS[name]!;
      if (!leaves) continue;
      for await (const texts of tableRows(client, table, leaves, params, true)) {
        if (name === "artifact_upload_parts") {
          for (const text of texts) {
            const row = JSON.parse(text) as { spaceId?: unknown; storageKey?: unknown };
            if (typeof row.spaceId === "string" && typeof row.storageKey === "string") {
              const key = artifactObjectKey(row.spaceId, row.storageKey);
              if (key) leavingFiles.add(key);
            }
          }
        }
        await hold(name, texts);
      }
    }
    const outside = await referencesFromOutside(client, catalog, tables);
    if (outside.length)
      throw new TransferError(
        `Rows that do not move point at rows that would be deleted, so nothing was deleted:\n  ${outside.join("\n  ")}`,
      );
    homes = scanned.keys.filter((key) => key.startsWith("homes/"));
    files = [...scanned.keys, ...scanned.missing, ...leavingFiles].filter(
      (key) => !key.startsWith("homes/"),
    );
    if (!input.confirm) {
      await client.query("ROLLBACK");
      return { counts, files: files.length + homes.length, deleted: false };
    }
    // Every row goes by its key; triggers would schedule work for rows that are leaving.
    await client.query("SET LOCAL session_replication_role = replica");
    for (const table of tables) {
      const key = catalog.tables
        .get(table)!
        .primaryKey.map((column) => `t.${quote(column)} = h.${quote(column)}`)
        .join(" AND ");
      await client.query(`DELETE FROM ${quote(table)} t USING ${held(table)} h WHERE ${key}`);
    }
    await client.query("COMMIT");
  } catch (error) {
    await bestEffort("roll back the space transfer deletion", client.query("ROLLBACK"));
    throw error;
  } finally {
    client.release();
  }
  const objects = [...files, ...homes];
  if (objects.length && input.storage) {
    try {
      await input.storage.delete(objects);
    } catch (error) {
      // The rows are gone, so no later run can find these keys again.
      input.log(
        `Rows deleted, but deleting stored files failed. Delete these keys by hand:\n${objects.join("\n")}`,
      );
      throw error;
    }
    input.log(`stored files deleted: ${objects.length}`);
  }
  return { counts, files: objects.length, deleted: true };
}
