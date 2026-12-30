import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, vi } from "vitest";
import { TEST_BILLING_CONFIGURATION } from "./billing-configuration.js";
import { pinLocalSecretStore } from "./pin-secret-store.js";

// Files that share loaded modules must not leave fake timers behind for the next file. Vitest
// undoes spies and stubs only before each test, so a file's last ones are undone here as well.
afterEach(() => {
  vi.useRealTimers();
});
// Stand-ins for native modules (aliased in vitest.config.ts) start each test from their defaults.
const stubResets = Symbol.for("rakazo.test-stub-resets");
beforeEach(() => {
  const resets = (globalThis as { [stubResets]?: Set<() => void> })[stubResets];
  for (const reset of resets ?? []) reset();
});
afterAll(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

type DomWindow = {
  localStorage: Storage;
  sessionStorage: Storage;
  history: History;
  document: Document;
};

const domWindow: DomWindow | undefined =
  (globalThis as typeof globalThis & { jsdom?: { window: DomWindow } }).jsdom?.window ??
  (typeof window !== "undefined" && typeof document !== "undefined"
    ? (window as unknown as DomWindow)
    : undefined);

if (domWindow) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  // Vitest skips host globals even when their getters return undefined.
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: domWindow.localStorage,
  });
  afterAll(() => {
    domWindow.document.body.innerHTML = "";
    domWindow.document.head.innerHTML = "";
    domWindow.document.title = "";
    for (const attr of [...domWindow.document.documentElement.attributes]) {
      domWindow.document.documentElement.removeAttribute(attr.name);
    }
    domWindow.localStorage.clear();
    domWindow.sessionStorage.clear();
    try {
      domWindow.history.replaceState(null, "", "/");
    } catch {
      // Ignore if a test reconfigured jsdom to an opaque origin.
    }
    if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
}

/**
 * `pnpm test` must stay emulator-only even when a developer .env points at
 * Pi, Docker, Graphile, or live Composio. Opt-in canaries set VERIFY_PROVIDERS.
 */
if (!process.env.VERIFY_PROVIDERS) {
  process.env.RAKAZO_LIVE_MODEL_CATALOG = "off";
  process.env.AGENT_RUNTIME = "scripted";
  process.env.SANDBOX_PROVIDER = "fake";
  process.env.CLOUD_AGENT_PROVIDER = "emulator";
  process.env.MEDIA_GENERATION_PROVIDER = "disabled";
  delete process.env.MEDIA_GENERATION_API_KEY;
  process.env.PAID_SERVICES_PROVIDER = "disabled";
  delete process.env.PAID_SERVICES_API_KEY;
  process.env.CREDENTIAL_PROXY_PROVIDER = "disabled";
  delete process.env.CURSOR_API_KEY;
  process.env.WAKEUP_DRIVER = "memory";
  delete process.env.COMPOSIO_API_KEY;
  delete process.env.INTEGRATIONS_CATALOG_URL;
  delete process.env.EMAIL_PROVIDER;
  delete process.env.EMAIL_API_KEY;
  delete process.env.SMTP_URL;
  delete process.env.BOT_EMAIL_SMTP_URL;
  pinLocalSecretStore();
  if (!process.env.VERIFY_DATABASE) {
    delete process.env.DATABASE_URL;
    delete process.env.REALTIME_DATABASE_URL;
  }
}
delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
delete process.env.OTEL_EXPORTER_OTLP_HEADERS;
delete process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
delete process.env.OTEL_EXPORTER_OTLP_TRACES_HEADERS;
delete process.env.OTEL_EXPORTER_OTLP_PROTOCOL;
delete process.env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL;
delete process.env.OTEL_CAPTURE_CONTENT;
delete process.env.AXIOM_TOKEN;
delete process.env.AXIOM_DATASET;
delete process.env.SENTRY_DSN;
delete process.env.SENTRY_BROWSER_DSN;
if (!process.env.VERIFY_LOGGING) {
  process.env.LOG_LEVEL = "off";
}

// Every test sells the same fake plans; a test of another configuration stubs it.
process.env.BILLING_CONFIGURATION = JSON.stringify(TEST_BILLING_CONFIGURATION);

// Tests must never export product analytics to a configured collector.
process.env.ANALYTICS_PROVIDER = "none";

const workerDbSymbol = Symbol.for("rakazo.worker-test-db");

interface WorkerTestDb {
  migrationUrl: string;
  runtimeUrl: string;
  realtimeUrl: string;
  truncateSql: string | null;
  ownerPool: ReturnType<typeof import("@rakazo/db").createPool> | null;
  fileSeq: number;
}

function withCacheScope(connectionString: string, fileSeq: number): string {
  // Unique connection string per file so in-process caches keyed by URL (e.g. deployment config)
  // never serve rows from a previous file after TRUNCATE, without overriding application_name.
  const url = new URL(connectionString);
  url.searchParams.set("rakazo_test_seq", String(fileSeq));
  return url.href;
}

// Postgres suites connect as the runtime login. A protected table reached
// without runAsTenant/runAsSystem returns nothing there, as in production, so
// fail the suite on it instead. Loaded only then: other tests need no database.
if (process.env.VERIFY_DATABASE) {
  const { createPool, drainUnscopedDatabaseAccess } = await import("@rakazo/db");
  // Each app reconciles all durable work in its database, including a fixture's unfinished
  // runs, so parallel workers each get a copy of the pristine migrated database. Shared-worker
  // suites reuse their worker's database copy and truncate all tables between files instead of
  // running CREATE DATABASE ... TEMPLATE for every file.
  if (process.env.COPY_TEST_DATABASE) {
    const reuseWorkerDb = process.env.RAKAZO_REUSE_WORKER_DB === "1";
    const workerGlobals = globalThis as { [workerDbSymbol]?: WorkerTestDb };
    const existing = reuseWorkerDb ? workerGlobals[workerDbSymbol] : undefined;

    if (existing) {
      if (existing.truncateSql && existing.ownerPool) {
        const client = await existing.ownerPool.connect();
        let failed = false;
        try {
          await client.query("BEGIN");
          // Bypass append-only BEFORE TRUNCATE triggers (e.g. billing_audit_events) for this reset.
          await client.query("SET LOCAL session_replication_role = 'replica'");
          await client.query(existing.truncateSql);
          await client.query("COMMIT");
        } catch (error) {
          failed = true;
          await client.query("ROLLBACK").catch(() => undefined);
          throw error;
        } finally {
          client.release(failed);
        }
      }
      existing.fileSeq += 1;
      process.env.DATABASE_URL = withCacheScope(existing.runtimeUrl, existing.fileSeq);
      process.env.DATABASE_MIGRATION_URL = withCacheScope(existing.migrationUrl, existing.fileSeq);
      process.env.REALTIME_DATABASE_URL = withCacheScope(existing.realtimeUrl, existing.fileSeq);
    } else {
      const owner = new URL(process.env.DATABASE_MIGRATION_URL!);
      const template = owner.pathname.slice(1);
      const copy = `${template}_${randomUUID().replaceAll("-", "")}`;
      owner.pathname = "/postgres";
      const admin = createPool(owner.href, { poolMax: 1 });
      try {
        await admin.query(`CREATE DATABASE "${copy}" TEMPLATE "${template}"`);
        // Timestamp columns hold UTC and SQL compares them with CURRENT_TIMESTAMP, as on the
        // UTC servers we deploy to; a developer's Postgres otherwise takes the machine's zone.
        await admin.query(`ALTER DATABASE "${copy}" SET timezone TO 'UTC'`);
      } finally {
        await admin.end();
      }
      const urls = new Map<string, string>();
      for (const name of ["DATABASE_URL", "DATABASE_MIGRATION_URL", "REALTIME_DATABASE_URL"]) {
        const url = new URL(process.env[name]!);
        url.pathname = `/${copy}`;
        urls.set(name, url.href);
      }
      const runtimeUrl = urls.get("DATABASE_URL")!;
      const migrationUrl = urls.get("DATABASE_MIGRATION_URL")!;
      const realtimeUrl = urls.get("REALTIME_DATABASE_URL")!;

      if (reuseWorkerDb) {
        const ownerPool = createPool(migrationUrl, { poolMax: 1 });
        ownerPool.options.allowExitOnIdle = true;
        let truncateSql: string | null = null;
        try {
          const { rows } = await ownerPool.query<{ qualified: string }>(
            `SELECT format('%I.%I', schemaname, tablename) AS qualified
             FROM pg_tables
             WHERE (schemaname = 'public' AND tablename <> '_prisma_migrations')
                OR (schemaname = 'graphile_worker' AND tablename <> 'migrations')
             ORDER BY schemaname, tablename`,
          );
          if (rows.length) {
            truncateSql = `TRUNCATE TABLE ${rows.map((row) => row.qualified).join(", ")} RESTART IDENTITY CASCADE`;
          }
        } catch (error) {
          await ownerPool.end().catch(() => undefined);
          throw error;
        }
        if (truncateSql) {
          process.once("beforeExit", () => {
            void ownerPool.end().catch(() => undefined);
          });
        } else {
          await ownerPool.end();
        }
        workerGlobals[workerDbSymbol] = {
          migrationUrl,
          runtimeUrl,
          realtimeUrl,
          truncateSql,
          ownerPool: truncateSql ? ownerPool : null,
          fileSeq: 1,
        };
        process.env.DATABASE_URL = withCacheScope(runtimeUrl, 1);
        process.env.DATABASE_MIGRATION_URL = withCacheScope(migrationUrl, 1);
        process.env.REALTIME_DATABASE_URL = withCacheScope(realtimeUrl, 1);
      } else {
        process.env.DATABASE_URL = runtimeUrl;
        process.env.DATABASE_MIGRATION_URL = migrationUrl;
        process.env.REALTIME_DATABASE_URL = realtimeUrl;
      }
    }
  }
  afterAll(() => {
    const sites = drainUnscopedDatabaseAccess();
    if (sites.length) {
      throw new Error(
        `Database access without a tenant or system context:\n\n${sites.join("\n\n")}`,
      );
    }
  });
}
