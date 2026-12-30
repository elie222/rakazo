import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployMigrations } from "./deferred-migrations.js";

type Query = (sql: string) => Promise<{ rows: unknown[] }>;
const database = vi.hoisted(() => ({
  connect: vi.fn(async () => undefined),
  query: vi.fn<Query>(),
}));

/** Each call is one `prisma migrate deploy`, which fails when it throws. */
const prisma = vi.hoisted(() => vi.fn<() => void>());
vi.mock("node:worker_threads", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    Worker: class extends EventEmitter {
      constructor() {
        super();
        let code = 0;
        try {
          prisma();
        } catch {
          code = 1;
        }
        setImmediate(() => this.emit("exit", code));
      }
    },
  };
});
vi.mock("pg", () => ({
  Client: class {
    connect = database.connect;
    query = database.query;
    end = async () => undefined;
  },
}));

const dbPackageDir = fileURLToPath(new URL("../..", import.meta.url));
const migrationsDir = mkdtempSync(path.join(tmpdir(), "deferred-migrations-unit-"));
mkdirSync(path.join(migrationsDir, "20000101000000_add"));
const migration = path.join(migrationsDir, "20000101000000_add", "migration.sql");
const addColumn = "ALTER TABLE probe ADD COLUMN extra INT;\n";
const migrateFailed = new Error("prisma migrate deploy exited with code 1");
const failedMigration = (logs: string) => [
  { id: "migration-1", migration_name: "20000101000000_add", logs },
];
const deploy = () =>
  deployMigrations({
    migrationUrl: "postgres://owner@db.invalid/app",
    dbPackageDir,
    migrationsDir,
    lockRetryDelaysMs: [0],
  });
/** Answers the queries a deploy makes, with `unfinished` as the migrations left half applied. */
const answering =
  (unfinished: unknown[]): Query =>
  async (sql) => ({
    rows: sql.includes("to_regclass")
      ? [{ exists: false }]
      : sql.includes("finished_at IS NULL")
        ? unfinished
        : [],
  });

describe("deployMigrations", () => {
  beforeEach(() => {
    writeFileSync(migration, addColumn);
    prisma.mockReset();
    database.connect.mockReset().mockResolvedValue(undefined);
    database.query.mockReset();
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  });
  afterEach(() => vi.mocked(process.stdout.write).mockRestore());
  afterAll(() => rmSync(migrationsDir, { recursive: true, force: true }));

  it("retries a migration that lost a lock even when comments mention transaction boundaries", async () => {
    writeFileSync(
      migration,
      `-- Quick to commit.\n${addColumn}-- Build the index concurrently later.\n`,
    );
    database.query.mockImplementation(answering(failedMigration("ERROR: 55P03 lock timeout")));
    prisma.mockImplementationOnce(() => {
      throw migrateFailed;
    });
    await expect(deploy()).resolves.toBeUndefined();
    expect(prisma).toHaveBeenCalledTimes(2);
  });

  it.each([
    "CREATE TABLE saved (id INT);\nALTER TABLE probe ADD COLUMN extra INT;",
    "BEGIN; SELECT '--'; COMMIT;",
    "/* -- */ CREATE INDEX CONCURRENTLY probe_idx ON probe (id);",
    "CREATE INDEX CONCURRENTLY probe_idx ON probe (id);",
  ])("does not roll back or retry after a lock conflict in %s", async (sql) => {
    writeFileSync(migration, sql);
    database.query.mockImplementation(answering(failedMigration("ERROR: 55P03 lock timeout")));
    prisma.mockImplementation(() => {
      throw migrateFailed;
    });
    await expect(deploy()).rejects.toEqual(migrateFailed);
    expect(prisma).toHaveBeenCalledTimes(1);
    expect(database.query).not.toHaveBeenCalledWith(
      expect.stringContaining("UPDATE _prisma_migrations"),
      expect.anything(),
    );
  });

  it("reports the migration's own failure when it did not lose a lock", async () => {
    database.query.mockImplementation(answering(failedMigration("ERROR: 42703 no such column")));
    prisma.mockImplementation(() => {
      throw migrateFailed;
    });
    await expect(deploy()).rejects.toEqual(migrateFailed);
    expect(prisma).toHaveBeenCalledTimes(1);
  });

  it("reports a failed lock check together with the migration's failure", async () => {
    const checkFailed = new Error("connection refused");
    database.query.mockImplementation(answering([]));
    prisma.mockImplementation(() => {
      // The check after the failed run is the next connection.
      database.connect.mockRejectedValueOnce(checkFailed);
      throw migrateFailed;
    });
    const failure = await deploy().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors).toEqual([migrateFailed, checkFailed]);
  });
});
