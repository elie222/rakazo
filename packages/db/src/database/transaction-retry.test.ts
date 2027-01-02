import { ClientError } from "@rakazo/core";
import { createLogger, createTestSink, getLogger, installLogger } from "@rakazo/logging";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { Prisma } from "../generated/prisma/client.js";
import {
  TransactionConflictError,
  transaction,
  withTransactionRetry,
} from "./transaction-retry.js";

const conflict = (code: string) => Object.assign(new Error("transaction failed"), { code });
const driverConflict = (originalCode: string) =>
  Object.assign(new Error("transaction failed"), {
    code: "P2010",
    meta: { driverAdapterError: { cause: { originalCode } } },
  });

describe("withTransactionRetry", () => {
  it.each([
    ["a Prisma write conflict or deadlock", conflict("P2034")],
    ["a Postgres deadlock", driverConflict("40P01")],
    ["a Postgres serialization failure", driverConflict("40001")],
    [
      "a serialization failure at commit, unwrapped",
      Object.assign(new Error("TransactionWriteConflict"), {
        name: "DriverAdapterError",
        cause: { originalCode: "40001", kind: "TransactionWriteConflict" },
      }),
    ],
    [
      "a transaction that never started",
      Object.assign(
        new Error("Transaction API error: Unable to start a transaction in the given time."),
        { code: "P2028" },
      ),
    ],
  ])("retries %s", async (_, error) => {
    const operation = vi.fn().mockRejectedValueOnce(error).mockResolvedValueOnce("committed");

    await expect(withTransactionRetry(operation)).resolves.toBe("committed");
    expect(operation).toHaveBeenCalledTimes(2);
  });

  it("logs each retried deadlock with the transaction that called it", async () => {
    const previous = getLogger();
    const sink = createTestSink();
    installLogger(createLogger({ service: "test", sinks: [sink] }));
    onTestFinished(() => installLogger(previous));
    const operation = vi.fn().mockRejectedValueOnce(driverConflict("40P01")).mockResolvedValue(1);

    async function pauseForCard() {
      return withTransactionRetry(operation);
    }
    await pauseForCard();
    expect(sink.events).toEqual([
      expect.objectContaining({
        level: "warn",
        message: "db.transaction.conflict_retried",
        operation: expect.stringContaining("pauseForCard"),
        code: "40P01",
        attempt: 1,
      }),
    ]);
  });

  it("gives up after three conflicting attempts", async () => {
    const error = conflict("P2034");
    const operation = vi.fn().mockRejectedValue(error);

    await expect(withTransactionRetry(operation)).rejects.toBe(error);
    expect(operation).toHaveBeenCalledTimes(3);
  });

  it("runs a transaction that found its reads changed again, then answers a conflict", async () => {
    const error = new TransactionConflictError("Changed while saving; retry");
    const operation = vi.fn().mockRejectedValue(error);

    await expect(withTransactionRetry(operation)).rejects.toMatchObject({ kind: "CONFLICT" });
    expect(error).toBeInstanceOf(ClientError);
    expect(operation).toHaveBeenCalledTimes(3);
  });

  it("does not retry a transaction that expired after it started", async () => {
    const error = Object.assign(
      new Error("Transaction API error: A query cannot be executed on an expired transaction."),
      { code: "P2028" },
    );
    const operation = vi.fn().mockRejectedValue(error);

    await expect(withTransactionRetry(operation)).rejects.toBe(error);
    expect(operation).toHaveBeenCalledOnce();
  });

  it("does not retry other failures", async () => {
    const error = conflict("P2002");
    const operation = vi.fn().mockRejectedValue(error);

    await expect(withTransactionRetry(operation)).rejects.toBe(error);
    expect(operation).toHaveBeenCalledOnce();
  });
});

describe("transaction", () => {
  it("runs Serializable isolation with automatic retry and logs the caller frame", async () => {
    const previous = getLogger();
    const sink = createTestSink();
    installLogger(createLogger({ service: "test", sinks: [sink] }));
    onTestFinished(() => installLogger(previous));

    const fakeTx = {} as Prisma.TransactionClient;
    let calls = 0;
    const $transaction = vi.fn(async (fn: (tx: Prisma.TransactionClient) => Promise<string>) => {
      calls += 1;
      if (calls === 1) throw driverConflict("40001");
      return fn(fakeTx);
    });
    const prisma = { $transaction } as unknown as Parameters<typeof transaction>[0];

    async function saveConfig() {
      return transaction(prisma, async () => "saved", { serializable: true });
    }

    await expect(saveConfig()).resolves.toBe("saved");
    expect($transaction).toHaveBeenCalledTimes(2);
    expect($transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
    });
    expect(sink.events).toEqual([
      expect.objectContaining({
        level: "warn",
        message: "db.transaction.conflict_retried",
        operation: expect.stringContaining("saveConfig"),
        code: "40001",
        attempt: 1,
      }),
    ]);
  });

  it("spaces out the retries of a contended transaction", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    onTestFinished(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });
    const error = conflict("P2034");
    const startedAt = Date.now();
    const tries: number[] = [];
    const $transaction = vi.fn(async () => {
      tries.push(Date.now() - startedAt);
      throw error;
    });
    const prisma = { $transaction } as unknown as Parameters<typeof transaction>[0];

    const saved = expect(
      transaction(prisma, async () => "never", { serializable: true, contendedAttempts: 4 }),
    ).rejects.toBe(error);
    await vi.runAllTimersAsync();
    await saved;
    expect(tries).toEqual([0, 10, 30, 70]);
  });

  it("omits the options argument when none are provided", async () => {
    const $transaction = vi.fn(async (fn: (tx: Prisma.TransactionClient) => Promise<number>) =>
      fn({} as Prisma.TransactionClient),
    );
    const prisma = { $transaction } as unknown as Parameters<typeof transaction>[0];

    await expect(transaction(prisma, async () => 42)).resolves.toBe(42);
    expect($transaction).toHaveBeenCalledWith(expect.any(Function));
  });

  it("delegates retries to an enclosing withTransactionRetry without multiplying attempts", async () => {
    const error = new TransactionConflictError("Changed while saving");
    const $transaction = vi.fn().mockRejectedValue(error);
    const prisma = { $transaction } as unknown as Parameters<typeof transaction>[0];

    await expect(
      withTransactionRetry(() => transaction(prisma, async () => "never", { serializable: true })),
    ).rejects.toBe(error);
    expect($transaction).toHaveBeenCalledTimes(3);
  });
});
