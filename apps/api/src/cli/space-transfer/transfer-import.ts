import type { Readable } from "node:stream";
import type { ObjectStorage } from "@rakazo/adapter-kit";
import type { Pool, PoolClient, PrismaClient } from "@rakazo/db";
import { bootstrapUserSpace, IsolationError, ownedOrganizationId } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { BundleEnd, BundleHeader } from "./transfer-bundle.js";
import { readBundle } from "./transfer-bundle.js";
import { holdOpen, TransferClock } from "./transfer-export.js";
import { assertBundleObjectKey } from "./transfer-files.js";
import type { DestinationSeals } from "./transfer-keys.js";
import type { Catalog, Row } from "./transfer-selection.js";
import { quote, readCatalog, schemaFingerprint, TransferError } from "./transfer-selection.js";
import { isSkipped, TABLE_PLANS } from "./transfer-tables.js";

/** Rows that name a row which does not exist, by foreign key; empty when every reference holds. */
export async function danglingReferences(client: PoolClient, catalog: Catalog) {
  const dangling: string[] = [];
  for (const key of catalog.foreignKeys) {
    const present = key.columns.map((column) => `c.${quote(column)} IS NOT NULL`).join(" AND ");
    const match = key.columns
      .map((column, index) => `p.${quote(key.referencedColumns[index]!)} = c.${quote(column)}`)
      .join(" AND ");
    const { rows } = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM ${quote(key.table)} c
        WHERE ${present} AND NOT EXISTS (SELECT 1 FROM ${quote(key.references)} p WHERE ${match})`,
    );
    if (rows[0]!.count !== "0")
      dangling.push(
        `${key.table} (${key.columns.join(", ")}) -> ${key.references}: ${rows[0]!.count}`,
      );
  }
  return dangling;
}

function insertError(table: string, error: unknown): Error {
  const { code, constraint } = (error ?? {}) as { code?: string; constraint?: string };
  if (code === "23505")
    return new TransferError(
      `${table} already has a row this bundle adds (${constraint ?? "unique key"}): import needs an install without these Spaces, members or organizations`,
    );
  return error instanceof Error ? error : new Error(String(error));
}

type ImportResult = {
  header: BundleHeader;
  end: BundleEnd;
  received: Record<string, number>;
  objects: number;
  committed: boolean;
};

/**
 * Writes a bundle in one transaction that commits only once every row is in, every sealed value
 * and space key opens with this install's keys, the counts match the source's and every
 * reference holds. Triggers stay off while rows land, so nothing reacts to them as new work.
 * Stored files go to object storage as they arrive; a failed import leaves those it wrote,
 * which a rerun writes again.
 */
export async function importBundle(input: {
  pool: Pool;
  bundle: Readable;
  seals: DestinationSeals;
  storage: ObjectStorage | undefined;
  dryRun: boolean;
  /** Accepts a rehearsal bundle; only for an install that exists to practice on. */
  rehearsal?: boolean;
  log: (line: string) => void;
}): Promise<ImportResult> {
  const records = readBundle(input.bundle);
  const first = await records.next();
  const header = first.value as BundleHeader;
  if (header.rehearsal && !input.rehearsal)
    throw new TransferError(
      "This bundle is a rehearsal: import it only into a throwaway install, with --rehearsal",
    );
  if (!header.rehearsal && input.rehearsal)
    throw new TransferError("--rehearsal takes only a bundle exported with --rehearsal");
  const clock = new TransferClock(input.log);
  const client = await input.pool.connect();
  try {
    await client.query("BEGIN");
    const catalog = await readCatalog(client);
    if (header.schema !== (await schemaFingerprint(client)))
      throw new TransferError(
        "The source and this install have different migrations: run the same release on both",
      );
    await input.seals.assertKeyCheck(header.keyCheck);
    await client.query("SET LOCAL session_replication_role = replica");
    await holdOpen(client);
    const received: Record<string, number> = {};
    const landed: string[] = [];
    const spaceIds = new Set(Array.isArray(header.spaceIds) ? header.spaceIds.map(String) : []);
    const homeStorageIds = new Set<string>();
    let objects = 0;
    let end: BundleEnd | undefined;
    for await (const record of records) {
      if (record.kind === "rows") {
        const plan = TABLE_PLANS[record.table];
        if (!plan || isSkipped(plan))
          throw new TransferError(`The bundle has rows for ${record.table}, which does not move`);
        for (const row of record.rows as Row[]) {
          await input.seals.assertReadable(row, plan.secrets, plan.rewrap);
          if (record.table === "computers" && typeof row.homeStorageId === "string")
            homeStorageIds.add(row.homeStorageId);
        }
        try {
          await client.query(
            `INSERT INTO ${quote(record.table)} SELECT * FROM json_populate_recordset(NULL::${quote(record.table)}, $1::json)`,
            [JSON.stringify(record.rows)],
          );
        } catch (error) {
          throw insertError(record.table, error);
        }
        received[record.table] = (received[record.table] ?? 0) + record.rows.length;
        if (record.table === "spaces")
          for (const row of record.rows as Row[]) landed.push(String(row.id));
        clock.rows(record.table, record.rows.length);
      } else if (record.kind === "object") {
        clock.endRows();
        assertBundleObjectKey(record.key, { spaceIds, homeStorageIds });
        if (input.dryRun || !input.storage) {
          if (!input.dryRun)
            throw new TransferError("The bundle has stored files: configure object storage first");
          for await (const _ of record.body);
        } else {
          await input.storage.put(record.key, record.body);
        }
        objects++;
        if (objects % 50 === 0) input.log(`stored files: ${objects}`);
      } else if (record.kind === "end") {
        end = record;
      }
    }
    if (!end) throw new TransferError("The bundle ended early");
    clock.step(`${objects} stored files`);
    if (!end.receipt !== Boolean(header.rehearsal))
      throw new TransferError("The bundle's receipt does not match whether it is a rehearsal");
    const tables = new Set([...Object.keys(end.rows), ...Object.keys(received)]);
    const short = [...tables].filter((table) => end.rows[table] !== received[table]);
    if (short.length || end.objects !== objects)
      throw new TransferError(
        `The bundle's counts do not match what arrived (${short.join(", ") || "stored files"})`,
      );
    // A practice copy holds real connections and computers: it must never act on them.
    if (header.rehearsal) {
      await client.query(`UPDATE spaces SET "pausedAt" = now() WHERE id = ANY($1)`, [landed]);
      await client.query(
        `UPDATE computers SET "providerRef" = NULL, state = 'stopped', "controlHolder" = 'none',
           "controlLeaseId" = NULL, "controlLeaseExpiresAt" = NULL, "controlBotId" = NULL,
           "controlUserId" = NULL, "screenUrl" = NULL, "runningSince" = NULL,
           "runningSize" = NULL, "runningSizeSince" = NULL
         WHERE "spaceId" = ANY($1)`,
        [landed],
      );
    }
    if (!header.rehearsal && received.meeting_calendar_connections) {
      // Only the destination provider can confirm an upcoming reservation. Its sync
      // finds an existing participant by session before creating one.
      await client.query(
        `UPDATE meeting_calendar_bookings AS booking SET linked = false
        FROM meeting_calendar_connections AS connection
        WHERE booking."connectionId" = connection.id AND connection."spaceId" = ANY($1)
          AND connection."accountCiphertext" IS NOT NULL AND booking."startsAt" > now()`,
        [landed],
      );
      // A reused session bypasses the reservation path that normally creates its expiry job.
      await client.query(
        `SELECT graphile_worker.add_job('meeting.work',
        json_build_object('sessionId', s.id, 'action', 'expire'), queue_name := 'meeting:' || s.id,
        run_at := s."expiresAt", job_key := 'meeting:' || s.id || ':expire')
        FROM meeting_sessions s
        WHERE s."spaceId" = ANY($1) AND s."closedAt" IS NULL AND s."scheduledFor" IS NOT NULL
          AND EXISTS (SELECT 1 FROM meeting_calendar_bookings b WHERE b."sessionId" = s.id)`,
        [landed],
      );
      // The source's refresh jobs do not travel with password-based calendars.
      await client.query(
        `SELECT graphile_worker.add_job('meeting.calendar-sync',
        json_build_object('connectionId', id), queue_name := 'meeting-calendar:' || id,
        job_key := 'meeting-calendar:import:' || id)
        FROM meeting_calendar_connections
        WHERE "spaceId" = ANY($1) AND "accountCiphertext" IS NOT NULL`,
        [landed],
      );
    }
    const dangling = await danglingReferences(client, catalog);
    clock.step("references checked");
    if (dangling.length)
      throw new TransferError(`Rows would point at nothing:\n  ${dangling.join("\n  ")}`);
    await client.query(input.dryRun ? "ROLLBACK" : "COMMIT");
    clock.total();
    return { header, end, received, objects, committed: !input.dryRun };
  } catch (error) {
    await bestEffort("roll back the space transfer import", client.query("ROLLBACK"));
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Members whose own organization stayed on the source get a new personal one, as at signup, so
 * each has somewhere to create their own Spaces. Returns who got one.
 */
export async function giveMembersAHome(prisma: PrismaClient, pool: Pool, spaceIds: string[]) {
  const { rows } = await pool.query<{ userId: string }>(
    `SELECT "userId" FROM space_members WHERE "spaceId" = ANY($1)
     UNION SELECT m."userId" FROM member m JOIN spaces s ON s."organizationId" = m."organizationId"
      WHERE s.id = ANY($1)
     ORDER BY "userId"`,
    [spaceIds],
  );
  const housed: string[] = [];
  for (const { userId } of rows) {
    try {
      await ownedOrganizationId(prisma, userId);
    } catch (error) {
      if (!(error instanceof IsolationError)) throw error;
      await bootstrapUserSpace(prisma, { id: userId });
      housed.push(userId);
    }
  }
  return housed;
}
