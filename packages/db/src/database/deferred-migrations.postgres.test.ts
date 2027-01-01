import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  DEFERRED_MIGRATION_MARKER,
  deployMigrations,
  heldBackMigrations,
} from "./deferred-migrations.js";

// Creating schemas and running migrations need the owner login.
const databaseUrl = process.env.DATABASE_MIGRATION_URL ?? process.env.DATABASE_URL;
const dbTests = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;
const dbPackageDir = fileURLToPath(new URL("../..", import.meta.url));

dbTests("deferred migrations", () => {
  const stamp = `${process.pid}_${Date.now()}`;
  const table = `deferred_probe_${stamp}`;
  const added = `29990101000000_add_${stamp}`;
  const dropped = `29990101000001_drop_${stamp}`;
  const broken = `29990101000002_broken_${stamp}`;
  const laterTable = `deferred_later_${stamp}`;
  const laterAdded = `29990101000003_add_${stamp}`;
  const laterDropped = `29990101000004_drop_${stamp}`;
  const lockTable = `deferred_lock_${stamp}`;
  const lockAdded = `29990101000005_lock_${stamp}`;
  const mixedIndex = `29990101000005_mixed_${stamp}`;
  const indexAdded = `29990101000006_index_${stamp}`;
  const indexTable = `deferred_index_${stamp}`;
  const rolloutTable = `deferred_rollout_${stamp}`;
  const rolloutAdded = `29990101000007_rollout_add_${stamp}`;
  const rolloutDropped = `29990101000008_rollout_drop_${stamp}`;
  const retryTable = `deferred_retry_${stamp}`;
  const retryIndex = `29990101000009_retry_index_${stamp}`;
  const freshSchema = `deferred_fresh_${stamp}`;
  const dir = mkdtempSync(path.join(tmpdir(), "deferred-migrations-"));
  let client: Client;

  function migration(name: string, sql: string) {
    mkdirSync(path.join(dir, name));
    writeFileSync(path.join(dir, name, "migration.sql"), sql);
  }

  async function columns(name = table) {
    const { rows } = await client.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name = $1 ORDER BY 1",
      [name],
    );
    return rows.map((row) => row.column_name);
  }

  beforeAll(async () => {
    cpSync(path.join(dbPackageDir, "prisma/migrations"), dir, { recursive: true });
    migration(added, `CREATE TABLE "${table}" (id INT, gone INT);\n`);
    migration(dropped, `${DEFERRED_MIGRATION_MARKER}\nALTER TABLE "${table}" DROP COLUMN gone;\n`);
    client = new Client({ connectionString: databaseUrl });
    await client.connect();
    await client.query(`CREATE SCHEMA "${freshSchema}"`);
  });

  afterAll(async () => {
    await client.query(`DROP TABLE IF EXISTS "${table}"`);
    await client.query(`DROP TABLE IF EXISTS "${laterTable}"`);
    await client.query(`DROP TABLE IF EXISTS "${lockTable}"`);
    await client.query(`DROP TABLE IF EXISTS "${indexTable}"`);
    await client.query(`DROP TABLE IF EXISTS "${rolloutTable}"`);
    await client.query(`DROP TABLE IF EXISTS "${retryTable}"`);
    await client.query("DELETE FROM _prisma_migrations WHERE migration_name = ANY($1)", [
      [
        added,
        dropped,
        broken,
        laterAdded,
        laterDropped,
        lockAdded,
        mixedIndex,
        indexAdded,
        rolloutAdded,
        rolloutDropped,
        retryIndex,
      ],
    ]);
    await client.query('DELETE FROM "_deferred_migrations" WHERE name = ANY($1)', [
      [dropped, laterDropped, rolloutDropped],
    ]);
    await client.query(`DROP SCHEMA "${freshSchema}"`);
    await client.end();
    rmSync(dir, { recursive: true, force: true });
  });

  it("holds nothing back on a database with no migrations applied", async () => {
    const fresh = new URL(databaseUrl!);
    fresh.searchParams.set("options", `-c search_path=${freshSchema}`);
    await expect(heldBackMigrations(fresh.toString(), dir)).resolves.toEqual([]);
    await expect(heldBackMigrations(fresh.toString(), dir, [])).resolves.toEqual([]);
  });

  it("applies ordinary migrations at once and a deferred drop on the next run", async () => {
    await deployMigrations({ migrationUrl: databaseUrl!, dbPackageDir, migrationsDir: dir });
    expect(await columns()).toEqual(["gone", "id"]);
    await deployMigrations({ migrationUrl: databaseUrl!, dbPackageDir, migrationsDir: dir });
    expect(await columns()).toEqual(["id"]);
  });

  it("holds a failed rollout's deferred drop until a successful deployment contains it", async () => {
    migration(rolloutAdded, `CREATE TABLE "${rolloutTable}" (id INT, gone INT);\n`);
    migration(
      rolloutDropped,
      `${DEFERRED_MIGRATION_MARKER}\nALTER TABLE "${rolloutTable}" DROP COLUMN gone;\n`,
    );
    const previousMigrations = [added, dropped];
    const input = {
      migrationUrl: databaseUrl!,
      dbPackageDir,
      migrationsDir: dir,
      previousMigrations,
    };
    // B's migrations succeed, but its later health check fails and A remains deployed.
    await deployMigrations(input);
    expect(await columns(rolloutTable)).toEqual(["gone", "id"]);
    // Retrying B or deploying C must still use A's successful migration inventory.
    await deployMigrations(input);
    await deployMigrations(input);
    expect(await columns(rolloutTable)).toEqual(["gone", "id"]);
    await expect(heldBackMigrations(databaseUrl!, dir, [])).resolves.toContain(rolloutDropped);
    // Once B has deployed successfully, the following rollout may apply its deferred drop.
    await deployMigrations({
      ...input,
      previousMigrations: [...previousMigrations, rolloutDropped],
    });
    expect(await columns(rolloutTable)).toEqual(["id"]);
  });

  it("keeps holding a deferred drop back after a failed run", async () => {
    migration(laterAdded, `CREATE TABLE "${laterTable}" (id INT, gone INT);\n`);
    await deployMigrations({ migrationUrl: databaseUrl!, dbPackageDir, migrationsDir: dir });
    migration(broken, "SELECT * FROM no_such_table;\n");
    migration(
      laterDropped,
      `${DEFERRED_MIGRATION_MARKER}\nALTER TABLE "${laterTable}" DROP COLUMN gone;\n`,
    );
    await expect(
      deployMigrations({ migrationUrl: databaseUrl!, dbPackageDir, migrationsDir: dir }),
    ).rejects.toThrow();

    // Recover the way an operator would: mark the failed migration rolled back and fix it.
    await client.query(
      "UPDATE _prisma_migrations SET rolled_back_at = now() WHERE migration_name = $1",
      [broken],
    );
    writeFileSync(path.join(dir, broken, "migration.sql"), "SELECT 1;\n");
    await deployMigrations({ migrationUrl: databaseUrl!, dbPackageDir, migrationsDir: dir });
    expect(await columns(laterTable)).toEqual(["gone", "id"]);
    await deployMigrations({ migrationUrl: databaseUrl!, dbPackageDir, migrationsDir: dir });
    expect(await columns(laterTable)).toEqual(["id"]);
  });

  it("retries a migration that lost a lock to a running query", async () => {
    await client.query(`CREATE TABLE "${lockTable}" (id INT)`);
    migration(lockAdded, `ALTER TABLE "${lockTable}" ADD COLUMN extra INT;\n`);
    migration(
      mixedIndex,
      `CREATE INDEX CONCURRENTLY "${lockTable}_extra" ON "${lockTable}" (extra);`,
    );
    const reader = new Client({ connectionString: databaseUrl });
    await reader.connect();
    await reader.query("BEGIN");
    await reader.query(`LOCK TABLE "${lockTable}" IN ACCESS SHARE MODE`);
    // Release the lock as soon as Prisma has lost it and rolled the failed attempt back.
    const released = vi
      .waitFor(
        async () => {
          const { rows } = await client.query(
            "SELECT 1 FROM _prisma_migrations WHERE migration_name = $1 AND rolled_back_at IS NOT NULL",
            [lockAdded],
          );
          expect(rows).toHaveLength(1);
        },
        { interval: 25, timeout: 10_000 },
      )
      .then(() => reader.query("COMMIT"));

    try {
      await deployMigrations({
        migrationUrl: databaseUrl!,
        dbPackageDir,
        migrationsDir: dir,
        lockRetryDelaysMs: [200],
        lockTimeoutMs: 200,
      });
      await released;
    } finally {
      await reader.query("ROLLBACK").catch(() => {});
      await reader.end();
    }
    const retried = await client.query(
      "SELECT 1 FROM _prisma_migrations WHERE migration_name = $1 AND rolled_back_at IS NOT NULL",
      [lockAdded],
    );
    expect(retried.rows).toHaveLength(1);
    expect(await columns(lockTable)).toEqual(["extra", "id"]);
  });

  it("lets a concurrent index build wait for open transactions", async () => {
    await client.query(`CREATE TABLE "${indexTable}" (id INT)`);
    migration(
      indexAdded,
      `-- builds without blocking writes\nCREATE INDEX CONCURRENTLY "${indexTable}_id" ON "${indexTable}" (id);\n`,
    );
    const reader = new Client({ connectionString: databaseUrl });
    await reader.connect();
    await reader.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    await reader.query("SELECT 1");
    // Hold the snapshot past lockTimeoutMs while CREATE INDEX CONCURRENTLY is waiting on it.
    const released = vi
      .waitFor(
        async () => {
          const { rows } = await client.query(
            `SELECT 1 FROM pg_stat_activity
              WHERE query LIKE $1
                AND wait_event_type = 'Lock'
                AND now() - query_start > interval '200 milliseconds'`,
            [`%${indexTable}_id%`],
          );
          expect(rows).toHaveLength(1);
        },
        { interval: 25, timeout: 10_000 },
      )
      .then(() => reader.query("COMMIT"));

    try {
      await deployMigrations({
        migrationUrl: databaseUrl!,
        dbPackageDir,
        migrationsDir: dir,
        lockRetryDelaysMs: [],
        lockTimeoutMs: 100,
      });
      await released;
    } finally {
      await reader.query("ROLLBACK").catch(() => {});
      await reader.end();
    }
    const { rows } = await client.query("SELECT 1 FROM pg_indexes WHERE indexname = $1", [
      `${indexTable}_id`,
    ]);
    expect(rows).toHaveLength(1);
  });

  it("refuses to mark a concurrent index migration applied until its invalid index is repaired", async () => {
    const index = `${retryTable}_uniqueId`;
    const input = { migrationUrl: databaseUrl!, dbPackageDir, migrationsDir: dir };
    await client.query(`CREATE TABLE "${retryTable}" (id INT)`);
    await client.query(`INSERT INTO "${retryTable}" VALUES (1), (1)`);
    migration(
      retryIndex,
      `-- build online\nCREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "${index}" ON "${retryTable}" (id);`,
    );

    // Duplicate keys leave an invalid index behind even after the failed migration is resolved.
    await expect(deployMigrations(input)).rejects.toThrow();
    // Until then, Prisma still reports the unresolved failure.
    await expect(deployMigrations(input)).rejects.toThrow("exited with code 1");
    await client.query(
      "UPDATE _prisma_migrations SET rolled_back_at = now() WHERE migration_name = $1",
      [retryIndex],
    );
    await client.query(`DELETE FROM "${retryTable}"`);
    await expect(deployMigrations(input)).rejects.toThrow(`Index "${index}" is invalid`);
    const applied = await client.query(
      "SELECT 1 FROM _prisma_migrations WHERE migration_name = $1 AND finished_at IS NOT NULL",
      [retryIndex],
    );
    expect(applied.rows).toHaveLength(0);

    await client.query(`REINDEX INDEX "${index}"`);
    await deployMigrations(input);
  });
});
