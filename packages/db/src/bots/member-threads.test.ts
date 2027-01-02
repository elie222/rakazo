import { ClientError, WAITING_ON_USER_RUN_STATUSES, WORKING_RUN_STATUSES } from "@rakazo/core";
import { describe, expect, it, vi } from "vitest";
import { assertBotIdleForModeSwitch } from "./member-threads.js";

function mockTxForRuns(counts: { working: number; waiting: number }) {
  const runsQueries: Array<{ sql: string; values: unknown[] }> = [];
  const tx = {
    $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join("?");
      if (sql.includes("computerSwitching")) return [{ computerSwitching: false }];
      if (sql.includes("FROM runs")) {
        runsQueries.push({ sql, values });
        return [{ count: counts.working + counts.waiting, ...counts }];
      }
      return [];
    }),
  };
  return { tx: tx as never, runsQueries };
}

describe("assertBotIdleForModeSwitch", () => {
  it("tells the user to answer or cancel a pending request when only waiting-on-user runs exist", async () => {
    const { tx, runsQueries } = mockTxForRuns({ working: 0, waiting: 1 });

    await expect(assertBotIdleForModeSwitch(tx, "bot-1")).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof ClientError &&
        error.code === "CONFLICT" &&
        error.message ===
          "Answer or cancel this bot's pending request before changing who sees its chats.",
    );

    expect(runsQueries).toHaveLength(1);
    expect(runsQueries[0]?.sql).toContain("FILTER");
    expect(runsQueries[0]?.values).toContainEqual([...WORKING_RUN_STATUSES]);
    expect(runsQueries[0]?.values).toContainEqual([...WAITING_ON_USER_RUN_STATUSES]);
  });

  it.each([
    { working: 1, waiting: 0 },
    { working: 1, waiting: 1 },
  ])(
    "tells the user to wait for the bot to finish when working runs exist (%o)",
    async (counts) => {
      const { tx } = mockTxForRuns(counts);

      await expect(assertBotIdleForModeSwitch(tx, "bot-1")).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof ClientError &&
          error.code === "CONFLICT" &&
          error.message === "Wait for this bot to finish before changing who sees its chats.",
      );
    },
  );

  it("allows switching when no working or waiting runs exist", async () => {
    const { tx } = mockTxForRuns({ working: 0, waiting: 0 });
    await expect(assertBotIdleForModeSwitch(tx, "bot-1")).resolves.toBeUndefined();
  });
});
