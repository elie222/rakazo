import { AsyncLocalStorage } from "node:async_hooks";
import { abortableDelay, ClientError, jitterMs } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import type { PrismaClient } from "../generated/prisma/client.js";
import { Prisma } from "../generated/prisma/client.js";

// Transactions that lock the thread row before writing run state share the body budget: the
// lock is held up to 15s by snapshot reads, Prisma's 5s default counts that wait, and expiring
// fails a user stop, clear, send, reaction or card answer, a run's steering claim or takeover
// handoff, or a run whose work already finished. Only the timeout is shared; an explicit
// maxWait would override the client's longer connection wait, so a saturated pool that frees
// a connection late would fail the checkout instead of waiting.
export const THREAD_LOCK_TRANSACTION_OPTIONS = { timeout: 20_000 };

// Transactions that lock an organization's `model_credit_accounts` row wait in turn behind
// concurrent reservations, settlements, and grants on the same wallet. Prisma's 5s default counts
// that lock wait and expires mid-transaction. Omit `maxWait` so the client's longer pool-checkout
// wait stays intact.
export const CREDIT_ACCOUNT_LOCK_TRANSACTION_OPTIONS = { timeout: 20_000 };

const MAX_TRANSACTION_ATTEMPTS = 3;
const CONTENDED_BACKOFF_MS = 10;
const RETRYABLE_DATABASE_CODES = new Set(["40001", "40P01"]);
const inRetryLoop = new AsyncLocalStorage<boolean>();

type TransactionOptions = {
  /** Run at PostgreSQL `Serializable` isolation, always wrapped in conflict retry. */
  serializable?: boolean;
  isolationLevel?: Exclude<Prisma.TransactionIsolationLevel, "Serializable">;
  maxWait?: number;
  timeout?: number;
  /**
   * Tries in total for a write that many callers make at once. Each retry then waits a jittered,
   * doubling pause, so the callers that conflicted do not collide again.
   */
  contendedAttempts?: number;
};

type TransactionClient = Pick<PrismaClient, "$transaction">;

/**
 * A transaction found what it read changed under it. It is run again, and when that keeps
 * happening the caller is told to retry.
 */
export class TransactionConflictError extends ClientError {
  constructor(message: string) {
    super("CONFLICT", message);
    this.name = "TransactionConflictError";
  }
}

/**
 * Prisma's P2028 also covers a transaction that expired after running statements; only one
 * that never started (no connection within maxWait) is safe to run again.
 */
const UNSTARTED_TRANSACTION = /Unable to start a transaction in the given time/;

/** The Postgres or Prisma code of a deadlock or serialization failure, when the error is one. */
function conflictCodeOf(error: object): string | undefined {
  // A conflict at commit reaches the caller as the driver adapter's own error, unwrapped.
  const driverCode = (error as { cause?: { originalCode?: unknown } }).cause?.originalCode;
  if (typeof driverCode === "string" && RETRYABLE_DATABASE_CODES.has(driverCode)) return driverCode;
  const prismaError = error as {
    code?: unknown;
    meta?: { driverAdapterError?: { cause?: { originalCode?: unknown } } };
  };
  const databaseCode = prismaError.meta?.driverAdapterError?.cause?.originalCode;
  if (typeof databaseCode === "string" && RETRYABLE_DATABASE_CODES.has(databaseCode))
    return databaseCode;
  return prismaError.code === "P2034" ? "P2034" : undefined;
}

/** The frame that called the transaction helper, so a logged conflict names its transaction. */
function operationOf(site: Error): string | undefined {
  return site.stack?.split("\n")[2]?.trim().replace(/^at /, "");
}

async function retryTransaction<T>(
  site: Error,
  operation: () => Promise<T>,
  contendedAttempts?: number,
): Promise<T> {
  const attempts = contendedAttempts ?? MAX_TRANSACTION_ATTEMPTS;
  return inRetryLoop.run(true, async () => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await operation();
      } catch (error) {
        if (!error || typeof error !== "object") throw error;
        const code = conflictCodeOf(error);
        const retryable =
          code !== undefined ||
          error instanceof TransactionConflictError ||
          (error instanceof Error && UNSTARTED_TRANSACTION.test(error.message));
        if (!retryable || attempt >= attempts) throw error;
        if (code)
          getLogger().warn("db.transaction.conflict_retried", {
            operation: operationOf(site),
            code,
            attempt,
          });
        if (contendedAttempts)
          await abortableDelay(jitterMs(CONTENDED_BACKOFF_MS * 2 ** (attempt - 1)));
      }
    }
  });
}

function toPrismaTransactionOptions(options?: TransactionOptions) {
  if (!options) return undefined;
  const { serializable, isolationLevel, maxWait, timeout } = options;
  const resolvedIsolation = serializable
    ? Prisma.TransactionIsolationLevel.Serializable
    : isolationLevel;
  const resolved = {
    ...(resolvedIsolation !== undefined ? { isolationLevel: resolvedIsolation } : {}),
    ...(maxWait !== undefined ? { maxWait } : {}),
    ...(timeout !== undefined ? { timeout } : {}),
  };
  return Object.keys(resolved).length > 0 ? resolved : undefined;
}

/**
 * Run an interactive Prisma transaction with automatic retry on serialization failures,
 * deadlocks, and unstarted-transaction checkout timeouts.
 *
 * When already inside an enclosing `withTransactionRetry`, runs one attempt directly so
 * pre-transaction preparation and the transaction retry together without multiplying attempts.
 */
export async function transaction<T>(
  prisma: TransactionClient,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
  options?: TransactionOptions,
): Promise<T> {
  const prismaOptions = toPrismaTransactionOptions(options);
  const run = () =>
    prismaOptions ? prisma.$transaction(fn, prismaOptions) : prisma.$transaction(fn);
  if (inRetryLoop.getStore()) return run();
  return retryTransaction(new Error(), run, options?.contendedAttempts);
}

export async function withTransactionRetry<T>(operation: () => Promise<T>): Promise<T> {
  return retryTransaction(new Error(), operation);
}
