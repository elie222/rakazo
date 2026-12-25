import type { ObjectStorage } from "@rakazo/adapter-kit";
import type { PoolClient } from "@rakazo/db";
import type { TransferFiles } from "./transfer-files.js";
import type { Catalog, SelectedBatch, TransferScope } from "./transfer-selection.js";
import { quote, SelectionDigest, selectRows } from "./transfer-selection.js";
import { isSkipped, TABLE_PLANS } from "./transfer-tables.js";

/**
 * Organizations that leave the source with their Spaces: every Space of theirs moves, and no
 * billing record the source keeps names them. A kept organization stays with its own rows.
 */
export async function organizationsLeaving(
  client: PoolClient,
  catalog: Catalog,
  scope: TransferScope,
) {
  const { rows } = await client.query<{ id: string }>(
    `SELECT o.id FROM organization o WHERE o.id = ANY($1)
        AND NOT EXISTS (SELECT 1 FROM spaces s WHERE s."organizationId" = o.id AND NOT (s.id = ANY($2)))
      ORDER BY o.id`,
    [scope.organizationIds, scope.spaceIds],
  );
  const kept = new Set<string>();
  for (const key of catalog.foreignKeys) {
    const plan = Object.hasOwn(TABLE_PLANS, key.table) ? TABLE_PLANS[key.table] : undefined;
    if (key.references !== "organization" || !plan || !isSkipped(plan) || plan.leaves) continue;
    const { rows: named } = await client.query<{ id: string }>(
      `SELECT DISTINCT ${quote(key.columns[0]!)} AS id FROM ${quote(key.table)} WHERE ${quote(key.columns[0]!)} = ANY($1)`,
      [rows.map((row) => row.id)],
    );
    for (const row of named) kept.add(row.id);
  }
  return {
    leaving: rows.map((row) => row.id).filter((id) => !kept.has(id)),
    kept: [...kept].sort(),
  };
}

/**
 * The rows `delete-source` removes, as the source holds them: the Spaces' rows, then the rows of
 * organizations that leave whole. Members' own rows are not part of it, so they may keep changing.
 */
export async function* leavingRows(
  client: PoolClient,
  catalog: Catalog,
  scope: TransferScope,
  leaving: string[],
  lock = false,
): AsyncGenerator<SelectedBatch> {
  yield* selectRows(client, catalog, scope, ["space"], lock);
  yield* selectRows(
    client,
    catalog,
    { ...scope, organizationIds: leaving },
    ["organization"],
    lock,
  );
}

/** What the import prints and `delete-source` checks: the leaving rows and their stored files. */
export async function receiptDigest(
  rows: AsyncIterable<SelectedBatch>,
  files: TransferFiles,
  storage: ObjectStorage | undefined,
  onBatch?: (batch: SelectedBatch) => Promise<void>,
) {
  const digest = new SelectionDigest();
  for await (const batch of rows) {
    digest.add(batch.table.name, batch.texts);
    for (const row of batch.rows) files.add(batch.table.name, row);
    await onBatch?.(batch);
  }
  const { keys, missing } = await files.resolve(storage);
  for (const key of [...keys, ...missing].sort()) digest.addObject(key);
  return { receipt: digest.digest(), keys, missing };
}
