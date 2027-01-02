import { hostname } from "node:os";
import { PrismaPg } from "@prisma/adapter-pg";
import type { KeyProvider } from "@rakazo/adapter-kit";
import { errorMessage, retry } from "@rakazo/core";
import { resolveContentEncryption } from "@rakazo/core/node/secrets-guard";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { ClientConfig, PoolClient } from "pg";
import { Client, Pool } from "pg";
import { withContentEncryption } from "../encryption/content-encryption.js";
import {
  ContentKeyRing,
  LocalKeyProvider,
  lazyKeyProvider,
  masterKeysFromEnv,
  PgSpaceKeyStore,
} from "../encryption/content-keys.js";
import { PrismaClient } from "../generated/prisma/client.js";
import {
  withDeploymentConfigCache,
  withDeploymentConfigTransactionTracking,
} from "./deployment-config-cache.js";
import { beginDriverCall } from "./query-timing.js";
import {
  currentDbContext,
  installDbContext,
  rlsBypassKey,
  WRAPPED_OPERATION_OPTIONS,
  withRowLevelSecurity,
} from "./row-security.js";
import { withTextSanitization } from "./text-sanitization.js";

export type Db = PrismaClient;

export interface DbClientOptions {
  poolMax?: number;
  /** Close a client idle this many ms, in the main and key pools. 0 (the default) keeps them open. */
  idleTimeoutMillis?: number;
  applicationName?: string;
  /** Wraps per-space content keys. Defaults to master keys from the environment. */
  keyProvider?: KeyProvider;
  /** Encrypt new content. Defaults to CONTENT_ENCRYPTION (see resolveContentEncryption). */
  encryptContent?: boolean;
  /** Prepare repeated statements once per connection. Needs direct connections, not a transaction pooler. */
  nameStatements?: boolean;
  /** Called after each scoped Prisma query succeeds against Postgres. */
  onQuerySuccess?: () => void;
}

const DEFAULT_POOL_MAX = 4;
const CHECKOUT_TIMEOUT_MS = 10_000;
const CONNECT_RETRY_ATTEMPTS = 8;
const SLOW_CHECKOUT_MS = 1_000;
const SATURATION_REPORT_INTERVAL_MS = 10_000;

/**
 * Probe a quiet connection after 10s instead of the OS default of hours, so one a failover cut
 * without closing it is found dead within seconds instead of hanging the work that holds it.
 */
export const DATABASE_KEEPALIVE = { keepAlive: true, keepAliveInitialDelayMillis: 10_000 };

/**
 * The same probes from the server's side, so a machine that vanished without closing its
 * connections loses them, and the locks they hold, after about a minute instead of hours.
 * TCP_USER_TIMEOUT covers a connection with unacknowledged data, which is never probed.
 * A statement, not startup options, because connection poolers refuse options they do not know.
 */
export async function setServerKeepalive(client: {
  query(sql: string): Promise<unknown>;
}): Promise<void> {
  await client.query(
    "SELECT set_config('tcp_keepalives_idle', '30', false), set_config('tcp_keepalives_interval', '10', false), set_config('tcp_keepalives_count', '3', false), set_config('tcp_user_timeout', '60000', false)",
  );
}

/**
 * A query that never answers is on a connection that died mid-query. Longer than the longest
 * transaction any work may hold, so it only ends queries no server is running anymore.
 */
const QUERY_TIMEOUT_MS = WRAPPED_OPERATION_OPTIONS.timeout + 30_000;

export function createPool(connectionString: string, options: DbClientOptions = {}): Pool {
  const opening = new WeakMap<object, number>();
  class TrackedClient extends Client {
    constructor(config?: ClientConfig) {
      super(config);
      opening.set(this, performance.now());
    }
  }
  const pool = connectionPool(connectionString, options, TrackedClient);
  const instance = hostname();
  const reportCheckout = saturationReporter(pool, options.applicationName, Date.now);
  installDbContext(pool, (startedAt, result) => {
    const finishedAt = performance.now();
    const waitMs = finishedAt - startedAt;
    if ("acquireError" in result) {
      const { acquireError } = result;
      const failure = isPoolCheckoutTimeout(acquireError)
        ? "pool_timeout"
        : acquireError instanceof Error &&
            acquireError.message === "Connection terminated due to connection timeout"
          ? "connect_timeout"
          : "acquire";
      return reportCheckout(waitMs, {
        "db.pool.instance": instance,
        "db.pool.acquire_ms": Math.round(waitMs),
        "db.pool.failure": failure,
      });
    }

    const { acquiredAt, client, sessionFailed } = result;
    const acquireMs = acquiredAt - startedAt;
    const openingStartedAt = opening.get(client);
    opening.delete(client);
    const connectMs = openingStartedAt === undefined ? 0 : acquiredAt - openingStartedAt;
    reportCheckout(waitMs, {
      "db.pool.instance": instance,
      "db.pool.acquire_ms": Math.round(acquireMs),
      "db.pool.connection": openingStartedAt === undefined ? "reused" : "new",
      "db.pool.queue_ms": Math.round(Math.max(0, acquireMs - connectMs)),
      "db.pool.connect_ms": Math.round(connectMs),
      "db.pool.session_ms": Math.round(finishedAt - acquiredAt),
      ...(sessionFailed && { "db.pool.failure": "session" }),
    });
  });
  return pool;
}

/** LISTEN uses a separate session whose credentials must never register as runtime RLS keys. */
export function createListenerPool(connectionString: string, applicationName: string): Pool {
  const pool = connectionPool(connectionString, { poolMax: 1, applicationName });
  installSaturationReport(pool, applicationName);
  return pool;
}

function connectionPool(
  connectionString: string,
  options: DbClientOptions,
  ClientCtor?: typeof Client,
): Pool {
  const pool = new Pool({
    ...(ClientCtor && { Client: ClientCtor }),
    connectionString,
    max: options.poolMax ?? DEFAULT_POOL_MAX,
    // Fail a checkout instead of queueing forever when Postgres is already at
    // max_connections (53300) or the pool is saturated.
    connectionTimeoutMillis: CHECKOUT_TIMEOUT_MS,
    // 0 disables idle eviction. Dropping idle clients and reopening them on the
    // next job burst is how a tight Postgres hits 53300; keep what we already have
    // unless the deployment asks for it (DB_POOL_IDLE_MS).
    idleTimeoutMillis: options.idleTimeoutMillis ?? 0,
    application_name: options.applicationName,
    query_timeout: QUERY_TIMEOUT_MS,
    ...DATABASE_KEEPALIVE,
    onConnect: setServerKeepalive,
  });
  // graphile-worker (and Node itself) require an 'error' listener on a shared
  // pool: an idle-client disconnect is otherwise an unhandled error that kills
  // the process and orphans the TCP sessions until Postgres times them out.
  pool.on("error", () => undefined);
  pool.on("connect", (client) => {
    client.on("error", () => undefined);
  });
  installConnectRetry(pool);
  return pool;
}

/**
 * The returned client encrypts user content at rest (see content-encryption.ts);
 * with encryption off it writes plaintext and still decrypts existing ciphertext.
 * Space keys use a separate two-connection pool that `pool.end()` also closes.
 */
export function createDb(
  connectionString: string,
  options: DbClientOptions = {},
): { prisma: PrismaClient; pool: Pool; contentKeys: ContentKeyRing } {
  // Read first, so an invalid CONTENT_ENCRYPTION stops startup before any pool opens.
  const encryptWrites = options.encryptContent ?? resolveContentEncryption();
  // Without the configured key manager, new space keys would quietly be wrapped by
  // master keys held on this host.
  if (!options.keyProvider && (process.env.MASTER_KEY_PROVIDER?.trim() || "local") !== "local")
    throw new Error(
      "MASTER_KEY_PROVIDER needs createDb(url, { keyProvider }) from @rakazo/adapters",
    );
  const pool = createPool(connectionString, options);
  const keyPool = createPool(connectionString, {
    poolMax: 2,
    idleTimeoutMillis: options.idleTimeoutMillis,
    applicationName: options.applicationName && `${options.applicationName}-keys`,
  });
  const end = pool.end.bind(pool) as () => Promise<void>;
  pool.end = (async () => {
    await bestEffort("close content key database pool", keyPool.end());
    await end();
  }) as Pool["end"];
  const contentKeys = new ContentKeyRing(
    options.keyProvider ?? lazyKeyProvider(() => new LocalKeyProvider(masterKeysFromEnv())),
    new PgSpaceKeyStore(keyPool),
    { encryptWrites },
  );
  const adapter = withAdapterQuerySuccess(
    new PrismaPg(
      pool,
      options.nameStatements ? { statementNameGenerator: createStatementNames() } : undefined,
    ),
    options.onQuerySuccess,
  );
  // A transaction waits for a connection as long as any other query does. Prisma's 2s
  // default failed runs whenever a busy pool took a few seconds to free a connection.
  const rawClient = new PrismaClient({
    adapter,
    transactionOptions: { maxWait: CHECKOUT_TIMEOUT_MS },
  });
  const client = withDeploymentConfigCache(rawClient, connectionString);
  // Row-level security rewrites findUnique through the client it wraps, which must
  // include content encryption. Prisma runs query callbacks in registration order,
  // so text sanitization runs before sending the final write arguments to Postgres.
  const prisma = withTextSanitization(
    withRowLevelSecurity(
      withContentEncryption(client, contentKeys),
      rlsBypassKey(connectionString),
    ),
  );
  return { prisma: withDeploymentConfigTransactionTracking(prisma), pool, contentKeys };
}

/** Enough for every statement the app repeats; past it, one-off texts stay unnamed. */
const NAMED_STATEMENTS_MAX = 500;

/**
 * Names each SQL text so Postgres parses and plans it once per connection instead of on every
 * call. Connections keep named statements until they close, so the number of names is bounded.
 */
export function createStatementNames(max = NAMED_STATEMENTS_MAX) {
  const names = new Map<string, string>();
  const seen = new Set<string>();
  return ({ sql }: { sql: string }): string => {
    const known = names.get(sql);
    if (known) return known;
    // Postgres refuses to reuse a prepared `SELECT *` once a migration has added a column.
    if (/\*(?!\))/.test(sql)) return "";
    // Lists of ids give a new text per length; only a text that comes back is worth a name.
    if (!seen.delete(sql)) {
      if (seen.size >= max) seen.clear();
      seen.add(sql);
      return "";
    }
    if (names.size >= max) return "";
    const name = `p${names.size}`;
    names.set(sql, name);
    return name;
  };
}

type AdapterQueryable = Pick<Awaited<ReturnType<PrismaPg["connect"]>>, "queryRaw" | "executeRaw">;

/**
 * Notifies `onQuerySuccess` as soon as a scoped SQL statement finishes at the driver adapter,
 * before Prisma extensions run asynchronous post-processing such as content decryption.
 */
export function withAdapterQuerySuccess<T extends Pick<PrismaPg, "connect">>(
  factory: T,
  onQuerySuccess?: () => void,
): T {
  const wrapQueryable = <Q extends AdapterQueryable>(queryable: Q): Q => {
    const queryRaw = queryable.queryRaw.bind(queryable);
    const executeRaw = queryable.executeRaw.bind(queryable);
    queryable.queryRaw = async (query) => {
      const scoped = onQuerySuccess && currentDbContext() !== undefined;
      const done = beginDriverCall();
      try {
        const result = await queryRaw(query);
        if (scoped) onQuerySuccess();
        return result;
      } finally {
        done?.();
      }
    };
    queryable.executeRaw = async (query) => {
      const scoped = onQuerySuccess && currentDbContext() !== undefined;
      const done = beginDriverCall();
      try {
        const result = await executeRaw(query);
        if (scoped) onQuerySuccess();
        return result;
      } finally {
        done?.();
      }
    };
    return queryable;
  };
  const connect = factory.connect.bind(factory);
  factory.connect = async () => {
    const adapter = wrapQueryable(await connect());
    const startTransaction = adapter.startTransaction.bind(adapter);
    adapter.startTransaction = async (isolationLevel) => {
      const done = beginDriverCall();
      try {
        return wrapQueryable(await startTransaction(isolationLevel));
      } finally {
        done?.();
      }
    };
    return adapter;
  };
  return factory;
}

function isConnectionLimitMessage(message: string): boolean {
  return (
    message.includes("Too many database connections opened") ||
    message.includes("sorry, too many clients already")
  );
}

export function isTooManyDatabaseConnections(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const code = "code" in current ? current.code : undefined;
    if (code === "P2037" || code === "53300") return true;
    const message = errorMessage(current);
    if (isConnectionLimitMessage(message)) return true;
    current = current instanceof Error ? current.cause : undefined;
  }
  return false;
}

/** pg-pool's error when no connection frees up within `connectionTimeoutMillis`. */
export function isPoolCheckoutTimeout(error: unknown): boolean {
  return error instanceof Error && error.message === "timeout exceeded when trying to connect";
}

/**
 * Postgres codes, Prisma codes and pg driver adapter error kinds that say the database cannot
 * take the work right now: read-only during a failover, shutting down or starting up, out of
 * connections, or not reachable.
 */
const UNAVAILABLE_CODES = new Set([
  "25006",
  "53300",
  "57P01",
  "57P02",
  "57P03",
  "08000",
  "08001",
  "08003",
  "08004",
  "08006",
  "P1001",
  "P1002",
  "P1017",
  "P2024",
  "P2037",
]);
const UNAVAILABLE_KINDS = new Set([
  "DatabaseNotReachable",
  "ConnectionClosed",
  "SocketTimeout",
  "TooManyConnections",
]);
/** Raw socket failures, which only count when the caller knows they came from a database connection. */
const SOCKET_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "ENOTFOUND"]);
/** pg's own errors for a connection that died: `query_timeout` firing, or the socket closing. */
const UNAVAILABLE_MESSAGE =
  /read-only transaction|^Connection terminated|Can't reach database server|^Query read timeout$/;

function someInErrorChain(
  error: unknown,
  match: (current: object, fields: Record<string, unknown>) => boolean,
  options: { followAggregateErrors?: boolean } = {},
): boolean {
  const seen = new Set<unknown>();
  const pending: unknown[] = [error];
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);
    const fields = current as Record<string, unknown>;
    if (match(current, fields)) return true;
    pending.push(fields.cause, fields.meta, fields.driverAdapterError);
    if (options.followAggregateErrors && Array.isArray(fields.errors)) {
      pending.push(...fields.errors);
    }
  }
  return false;
}

/** Whether a probe failed waiting for a local pool connection rather than reaching Postgres. */
export function isLocalPoolWaitTimeout(error: unknown): boolean {
  return someInErrorChain(
    error,
    (current, fields) => isPoolCheckoutTimeout(current) || fields.code === "P2024",
  );
}

/**
 * Whether an error means the database is unavailable rather than that the work is wrong, so
 * callers back off and wait instead of failing the work. Follows causes, Prisma's driver adapter
 * error and aggregated connection attempts. Socket errors also come from other services, so they
 * count only with `fromDatabaseConnection`.
 */
export function isDatabaseUnavailable(
  error: unknown,
  options: { fromDatabaseConnection?: boolean } = {},
): boolean {
  if (isTooManyDatabaseConnections(error)) return true;
  return someInErrorChain(
    error,
    (current, fields) => {
      if (isPoolCheckoutTimeout(current)) return true;
      for (const key of ["code", "originalCode"]) {
        const code = fields[key];
        if (typeof code !== "string") continue;
        if (UNAVAILABLE_CODES.has(code)) return true;
        if (options.fromDatabaseConnection && SOCKET_CODES.has(code)) return true;
      }
      if (typeof fields.kind === "string" && UNAVAILABLE_KINDS.has(fields.kind)) return true;
      return (
        current instanceof Error &&
        (isConnectionLimitMessage(current.message) || UNAVAILABLE_MESSAGE.test(current.message))
      );
    },
    { followAggregateErrors: true },
  );
}

export async function retryOnTooManyConnections<T>(
  operation: () => Promise<T>,
  options: {
    attempts?: number;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<T> {
  return retry(operation, {
    attempts: options.attempts ?? CONNECT_RETRY_ATTEMPTS,
    delayMs: (attempt) => Math.min(5_000, 200 * 2 ** attempt),
    retryable: isTooManyDatabaseConnections,
    ...(options.sleep ? { delay: options.sleep } : {}),
  });
}

export function installConnectRetry(pool: Pool): void {
  type ConnectCallback = (
    err: Error | undefined,
    client: PoolClient | undefined,
    done: (release?: boolean) => void,
  ) => void;
  const originalConnect = pool.connect.bind(pool) as () => Promise<PoolClient>;

  function connect(): Promise<PoolClient>;
  function connect(callback: ConnectCallback): void;
  function connect(callback?: ConnectCallback): Promise<PoolClient> | undefined {
    const connected = retryOnTooManyConnections(() => originalConnect());
    if (!callback) return connected;
    // The pool hands a callback `client.release` as `done`, and a no-op when connecting failed.
    connected.then(
      (client) => callback(undefined, client, client.release),
      (error: Error) => callback(error, undefined, () => {}),
    );
  }

  pool.connect = connect as Pool["connect"];
}

function saturationReporter(pool: Pool, name: string | undefined, now: () => number) {
  let reportedAt = -Infinity;
  return (waitMs: number, details?: Record<string, string | number>) => {
    const at = now();
    if (waitMs < SLOW_CHECKOUT_MS || at - reportedAt < SATURATION_REPORT_INTERVAL_MS) return;
    reportedAt = at;
    getLogger().warn("db.pool.saturated", {
      "db.pool.name": name,
      "db.pool.max": pool.options.max,
      "db.pool.total": pool.totalCount,
      "db.pool.idle": pool.idleCount,
      "db.pool.waiting": pool.waitingCount,
      "db.pool.wait_ms": Math.round(waitMs),
      ...details,
    });
  };
}

/** Warn about slow checkouts at most once per interval. */
export function installSaturationReport(
  pool: Pool,
  name: string | undefined,
  now: () => number = Date.now,
): void {
  type ConnectCallback = (
    err: Error | undefined,
    client: PoolClient | undefined,
    done: (release?: unknown) => void,
  ) => void;
  const originalConnect = pool.connect.bind(pool) as {
    (): Promise<PoolClient>;
    (callback: ConnectCallback): void;
  };
  const report = saturationReporter(pool, name, now);

  function connect(): Promise<PoolClient>;
  function connect(callback: ConnectCallback): void;
  function connect(callback?: ConnectCallback): Promise<PoolClient> | undefined {
    const startedAt = now();
    if (!callback) return originalConnect().finally(() => report(now() - startedAt));
    originalConnect((err, client, done) => {
      report(now() - startedAt);
      callback(err, client, done);
    });
  }

  pool.connect = connect as Pool["connect"];
}

export function parsePositiveInteger(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export type { Pool, PoolClient } from "pg";
export * from "../generated/prisma/client.js";
export { Prisma, PrismaClient } from "../generated/prisma/client.js";
