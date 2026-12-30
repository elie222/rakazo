import type { Writable } from "node:stream";
import type { ObjectStorage } from "@rakazo/adapter-kit";
import { WORKING_RUN_STATUSES } from "@rakazo/core";
import type { Pool, PoolClient } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { BundleWriter } from "./transfer-bundle.js";
import { TransferFiles } from "./transfer-files.js";
import { FollowUpCollector } from "./transfer-follow-ups.js";
import type { SealTranslator } from "./transfer-keys.js";
import { LocalRehearsal } from "./transfer-local.js";
import { leavingRows, organizationsLeaving, receiptDigest } from "./transfer-receipt.js";
import type { Row, TransferScope } from "./transfer-selection.js";
import {
  readCatalog,
  resolveScope,
  schemaFingerprint,
  selectRows,
  TransferError,
} from "./transfer-selection.js";
import type { CopiedTable } from "./transfer-tables.js";

/** Work in flight does not move: the Spaces are paused first. */
export async function assertNoWorkInFlight(client: PoolClient, scope: TransferScope) {
  const { rows } = await client.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM runs WHERE "spaceId" = ANY($1) AND status = ANY($2)`,
    [scope.spaceIds, [...WORKING_RUN_STATUSES]],
  );
  if (rows[0]!.count !== "0")
    throw new TransferError(
      `${rows[0]!.count} runs are still working in these Spaces: pause them and wait for the runs to end`,
    );
}

async function translate(row: Row, plan: CopiedTable, seals: SealTranslator) {
  for (const { column, recordId } of plan.secrets ?? []) {
    const value = row[column];
    if (typeof value === "string" && value) row[column] = await seals.secret(value, recordId(row));
  }
  for (const column of plan.cleared ?? []) row[column] = null;
  if (plan.rewrap) Object.assign(row, await seals.spaceKey(row));
}

/**
 * Writes the Spaces, their members and their stored files as one bundle. Runs in a read-only
 * snapshot, so the rows and their counts agree even if something writes meanwhile.
 */
export async function exportSpaces(input: {
  pool: Pool;
  spaceIds: string[];
  seals: SealTranslator;
  storage: ObjectStorage | undefined;
  dataDir: string;
  out: Writable;
  signal: AbortSignal;
  /** Skips the pause check and leaves the receipt out, so `delete-source` can never use it. */
  rehearsal?: boolean;
  log?: (line: string) => void;
}) {
  const clock = new TransferClock(input.log);
  const local = input.rehearsal
    ? new LocalRehearsal(input.dataDir, input.seals, input.signal)
    : undefined;
  const writer = new BundleWriter(input.out);
  const client = await input.pool.connect();
  let selection: { scope: TransferScope; followUps: FollowUpCollector } & Awaited<
    ReturnType<typeof receiptDigest>
  >;
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await holdOpen(client);
    const catalog = await readCatalog(client);
    const scope = await resolveScope(client, input.spaceIds);
    if (!input.rehearsal) await assertNoWorkInFlight(client, scope);
    await assertSeparateStorage(input.storage, input.seals.destination.storageMarker);
    const { leaving, kept } = await organizationsLeaving(client, catalog, scope);
    const scanned = await receiptDigest(
      leavingRows(client, catalog, scope, leaving),
      new TransferFiles(input.dataDir, local),
      input.storage,
    );
    clock.step("receipt and stored file list");
    await writer.header({
      schema: await schemaFingerprint(client),
      spaceIds: scope.spaceIds,
      keyCheck: await input.seals.destination.keyCheck(input.signal),
      createdAt: new Date().toISOString(),
      ...(input.rehearsal ? { rehearsal: true as const } : {}),
    });
    const followUps = new FollowUpCollector(scope);
    for await (const { table, plan, texts, rows } of selectRows(client, catalog, scope)) {
      // A table's last batch is written before the next table's clock starts.
      if (clock.table !== table.name) await writer.flush();
      clock.rows(table.name, rows.length);
      const changes = Boolean(plan.secrets || plan.cleared || plan.rewrap);
      for (const [index, row] of rows.entries()) {
        input.signal.throwIfAborted();
        followUps.add(table.name, row);
        if (changes) await translate(row, plan, input.seals);
        const converted = await local?.translate(table.name, row);
        await writer.row(table.name, changes || converted ? JSON.stringify(row) : texts[index]!);
      }
    }
    for (const key of local?.newKeys ?? []) await writer.row("space_keys", JSON.stringify(key));
    await writer.flush();
    clock.endRows();
    followUps.missingFiles(scanned.missing);
    followUps.keptOrganizations(kept);
    await followUps.leftBehind(client);
    await client.query("COMMIT");
    selection = { scope, followUps, ...scanned };
  } catch (error) {
    await bestEffort("end the space transfer snapshot", client.query("ROLLBACK"));
    throw error;
  } finally {
    client.release();
  }
  // Stored files take longest, so they stream after the snapshot ends.
  const vanished: string[] = [];
  for (const key of selection.keys) {
    input.signal.throwIfAborted();
    const body = await openObject(input.storage!, key, Boolean(input.rehearsal));
    if (body) await writer.object(key, body);
    else vanished.push(key);
  }
  await local?.write(writer);
  selection.followUps.missingFiles(vanished);
  clock.step(`${writer.objects} stored files`);
  await writer.end({
    ...(input.rehearsal ? {} : { receipt: selection.receipt }),
    followUps: selection.followUps.result(),
  });
  clock.total();
  return {
    scope: selection.scope,
    rows: writer.rows,
    objects: writer.objects,
    receipt: selection.receipt,
  };
}

/**
 * Files keep their keys, so a source and destination sharing a bucket would have `delete-source`
 * remove the destination's files. `keys` leaves a marker in the destination's storage to tell.
 */
/**
 * A stored file's body, with its first chunk already read, so a missing file fails before the
 * bundle names it. A rehearsal runs beside working computers, which replace their home versions
 * as they go: there a file deleted since the listing is skipped (null) instead of ending the
 * export. A real transfer runs paused, so a missing file still stops it.
 */
async function openObject(
  storage: ObjectStorage,
  key: string,
  rehearsal: boolean,
): Promise<AsyncIterable<Uint8Array> | null> {
  const parts = storage.get(key)[Symbol.asyncIterator]();
  let first: IteratorResult<Uint8Array>;
  try {
    first = await parts.next();
  } catch (error) {
    if (rehearsal && !(await stillStored(storage, key))) return null;
    throw error;
  }
  return (async function* () {
    for (let part = first; !part.done; part = await parts.next()) yield part.value;
  })();
}

async function stillStored(storage: ObjectStorage, key: string) {
  for await (const object of storage.list(key)) if (object.key === key) return true;
  return false;
}

async function assertSeparateStorage(storage: ObjectStorage | undefined, marker?: string) {
  if (!storage || !marker) return;
  for await (const object of storage.list(marker))
    if (object.key === marker)
      throw new TransferError(
        "The source and destination share object storage: give the destination its own bucket or prefix",
      );
}

/**
 * Logs how long each table and step takes, each measured from where the previous one ended, so
 * the times add up to the whole run: what the real move's downtime is planned from.
 */
export class TransferClock {
  private readonly started = performance.now();
  private mark = this.started;
  private current: { name: string; rows: number } | null = null;

  get table() {
    return this.current?.name;
  }

  constructor(private readonly log?: (line: string) => void) {}

  private lap(label: string) {
    const now = performance.now();
    this.log?.(`${label} in ${((now - this.mark) / 1000).toFixed(1)}s`);
    this.mark = now;
  }

  rows(table: string, count: number) {
    if (this.current?.name !== table) {
      this.endRows();
      this.current = { name: table, rows: 0 };
    }
    this.current.rows += count;
  }

  endRows() {
    if (this.current) this.lap(`${this.current.name}: ${this.current.rows} rows`);
    this.current = null;
  }

  step(label: string) {
    this.endRows();
    this.lap(label);
  }

  total() {
    this.log?.(`done in ${((performance.now() - this.started) / 1000).toFixed(1)}s`);
  }
}

/** A long transfer waits on the network between queries and scans whole tables. */
export async function holdOpen(client: PoolClient) {
  await client.query("SET LOCAL statement_timeout = 0");
  await client.query("SET LOCAL idle_in_transaction_session_timeout = 0");
}
