import { ClientError } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";

// Transactions that lock the thread row before writing run state share the body budget: the
// lock is held up to 15s by snapshot reads, Prisma's 5s default counts that wait, and expiring
// fails a user stop, clear, send, reaction or card answer, a run's steering claim or takeover
// handoff, or a run whose work already finished. Only the timeout is shared; an explicit
// maxWait would override the client's longer connection wait, so a saturated pool that frees
// a connection late would fail the checkout instead of waiting.
export const THREAD_LOCK_TRANSACTION_OPTIONS = { timeout: 20_000 };

const MAX_TRANSACTION_ATTEMPTS = 3;
const RETRYABLE_DATABASE_CODES = new Set(["40001", "40P01"]);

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

/** The frame that called withTransactionRetry, so a logged conflict names its transaction. */
function operationOf(site: Error): string | undefined {
  return site.stack?.split("\n")[2]?.trim().replace(/^at /, "");
}

export async function withTransactionRetry<T>(operation: () => Promise<T>): Promise<T> {
  const site = new Error();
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
      if (!retryable || attempt >= MAX_TRANSACTION_ATTEMPTS) throw error;
      if (code)
        getLogger().warn("db.transaction.conflict_retried", {
          operation: operationOf(site),
          code,
          attempt,
        });
    }
  }
}
