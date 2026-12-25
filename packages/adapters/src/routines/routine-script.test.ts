import type { PrismaClient } from "@rakazo/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readRoutineScript } from "./routine-script.js";

afterEach(() => vi.unstubAllEnvs());

const owner = { spaceId: "space", userId: "owner" };
const routine = { id: "routine", botId: "bot" };
const at = new Date();

type Saved = { code?: string; writtenBy?: string; status?: string };

/** Runs newest first; `usage` maps a run to [total calls, measured calls, tokens]. */
function read(saved: Saved[], usage: Record<string, [number, number, number]> = {}) {
  // Availability only checks that the executable exists; nothing runs here.
  vi.stubEnv("CODE_MODE_DENO", process.execPath);
  vi.stubEnv("CODE_MODE_BOT_IDS", "");
  const findMany = vi.fn().mockResolvedValue(
    saved.map(({ status = "completed", code = "return 1", writtenBy }, i) => ({
      id: i === 5 ? "writer" : `run-${i}`,
      status,
      createdAt: at,
      startedAt: at,
      task: { routineScript: JSON.stringify({ key: "key", code, writtenBy }) },
    })),
  );
  const findFirst = vi.fn().mockResolvedValue({ id: "writer", createdAt: at });
  const groupBy = vi.fn().mockResolvedValue(
    Object.entries(usage).map(([parentRunId, [calls, measured, tokens]]) => ({
      parentRunId,
      _count: { _all: calls, totalTokens: measured },
      _sum: { totalTokens: tokens },
    })),
  );
  const prisma = { run: { findMany, findFirst }, usageRecord: { groupBy } };
  return {
    findMany,
    findFirst,
    result: () => readRoutineScript(prisma as unknown as PrismaClient, owner, routine),
  };
}

describe("reading a routine's saved script", () => {
  it("shows the owner's private script and its last replay", async () => {
    const { findMany, result } = read([{ writtenBy: "writer" }]);
    expect(await result()).toEqual({
      code: "return 1",
      replayedAt: at.toISOString(),
    });
    expect(findMany.mock.calls[0]![0].where).toMatchObject({
      ...owner,
      thread: { userId: "owner", groupId: null },
    });
  });

  it("compares the writing run with measured replays of its script", async () => {
    const { findFirst, result } = read(
      [
        { writtenBy: "writer" },
        { writtenBy: "writer" }, // no model call: a real zero
        { writtenBy: "writer" }, // unmeasured
        { writtenBy: "other" },
        {}, // saved before the writer was recorded
        { writtenBy: "writer" }, // the writing run itself, when it is still recent
      ],
      { writer: [2, 2, 100], "run-0": [1, 1, 300], "run-2": [2, 1, 50], "run-3": [1, 1, 9000] },
    );
    expect((await result())?.tokens).toEqual({ writing: 100, replaying: 150 });
    expect(findFirst.mock.calls[0]![0].where).toMatchObject({ id: "writer", ...owner });
  });

  it("withholds a credential and drops a script the latest run did not keep", async () => {
    const code = `const token = "ghp_${"a1B2".repeat(10)}"`;
    // A writing run is not a replay of itself.
    expect(await read([{ code, writtenBy: "run-0" }]).result()).toEqual({ code: null });
    expect(await read([{ status: "failed" }, {}]).result()).toBeUndefined();
  });

  it("shows nothing with Code Mode off", async () => {
    const { findMany, result } = read([{}]);
    vi.stubEnv("CODE_MODE_DENO", "");
    expect(await result()).toBeUndefined();
    expect(findMany).not.toHaveBeenCalled();
  });
});
