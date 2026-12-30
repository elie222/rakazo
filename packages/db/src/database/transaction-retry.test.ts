import { ClientError } from "@rakazo/core";
import { createLogger, createTestSink, getLogger, installLogger } from "@rakazo/logging";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { TransactionConflictError, withTransactionRetry } from "./transaction-retry.js";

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
