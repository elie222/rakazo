import { describe, expect, it, vi } from "vitest";
import { assemblyTiming } from "./assembly-timing.js";
import {
  compactedHistoryCursor,
  connectRun,
  isContiguousAfterCursor,
  isFreshChat,
} from "./run-assembly-records.js";

type ConnectRunInput = Parameters<typeof connectRun>;

describe("connecting a run", () => {
  it.each([undefined, 2, -1])(
    "isolates memory for split deliveries (first sibling %s)",
    async (firstSiblingSeq) => {
      const provider = { recall: vi.fn() };
      const connected = await connectRun(
        { executorDeps: {} } as unknown as ConnectRunInput[0],
        {
          deps: { events: { append: async () => undefined } },
          run: { spaceId: "space", userId: "member", trigger: "webhook" },
          runId: "run",
          fence: 1,
          current: { startedAt: null },
          lease: { valid: true },
          abort: { controller: null },
        } as unknown as ConnectRunInput[1],
        {
          timing: assemblyTiming(),
          records: {
            bot: { id: "bot" },
            thread: { id: "chat", historyCompactedUpToSeq: 4 },
            configuredMemory: { defaultScope: "shared", provider },
            storedConnections: [],
            firstSiblingSeq,
          } as unknown as ConnectRunInput[2]["records"],
        },
      );
      expect(connected.semanticMemory).toBe(firstSiblingSeq == null ? provider : null);
      expect(connected.memoryScope).toBe(firstSiblingSeq == null ? "shared" : null);
    },
  );

  it("does not leave a failed tool discovery unhandled when a setup step throws before it is awaited", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const hold = {
        deps: {
          events: { append: async () => undefined },
          // A vi.fn rejection is observed by the spy itself and could never go unhandled.
          connector: { discoverTools: () => Promise.reject(new Error("discovery failed")) },
        },
        run: { spaceId: "space-1", userId: "user-1", trigger: "user", routineId: null },
        runId: "run-1",
        fence: 1,
        current: { startedAt: null },
        computerLease: null,
        lease: { valid: true },
        abort: { controller: null },
      } as unknown as ConnectRunInput[1];
      const records = {
        bot: { id: "bot-1" },
        thread: { id: "thread-1" },
        configuredMemory: null,
        storedConnections: [],
      } as unknown as ConnectRunInput[2]["records"];

      const connected = await connectRun(
        { executorDeps: {} } as unknown as ConnectRunInput[0],
        hold,
        { records, timing: assemblyTiming() },
      );
      // The steps that read history run here; one of them throwing leaves discovery unawaited.
      await new Promise((resolve) => setImmediate(resolve));

      expect(unhandled).not.toHaveBeenCalled();
      // The step that does await discovery still fails setup with its error.
      await expect(connected.discoveredPromise).rejects.toThrow("discovery failed");
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("defers connector discovery across triggers unless a checkpoint needs direct tools", async () => {
    const discoverTools = vi.fn(async (_ctx: { mcpDiscovery?: string }) => []);
    const run = async (trigger: string, checkpointNeedsDirectTools = false) => {
      await connectRun(
        { executorDeps: {} } as unknown as ConnectRunInput[0],
        {
          deps: { events: { append: async () => undefined }, connector: { discoverTools } },
          run: { spaceId: "space-1", userId: "user-1", trigger, routineId: null },
          runId: "run-1",
          fence: 1,
          current: { startedAt: null },
          computerLease: null,
          lease: { valid: true },
          abort: { controller: null },
        } as unknown as ConnectRunInput[1],
        {
          records: {
            bot: { id: "bot-1" },
            thread: { id: "thread-1" },
            configuredMemory: null,
            storedConnections: [],
            checkpointNeedsDirectTools,
          } as unknown as ConnectRunInput[2]["records"],
          timing: assemblyTiming(),
        },
      );
      return discoverTools.mock.calls.at(-1)?.[0]?.mcpDiscovery;
    };

    expect(await run("bot_message")).toBe("deferred");
    expect(await run("routine")).toBe("deferred");
    expect(await run("webhook")).toBe("deferred");
    expect(await run("bot_message", true)).toBe("resume");
    expect(await run("routine", true)).toBe("resume");
  });
});

it("only skips recovery reads for a never-started user run on its first lease", () => {
  const run = {
    trigger: "user",
    status: "queued",
    leaseFence: 0,
    startedAt: null,
    checkpoint: null,
  };
  const fresh = (overrides: Partial<Record<keyof typeof run, unknown>>, fence = 1) =>
    isFreshChat({ run: { ...run, ...overrides }, fence } as unknown as ConnectRunInput[1]);
  expect(fresh({})).toBe(true);
  expect(fresh({ leaseFence: 1 }, 2)).toBe(false);
  expect(fresh({ startedAt: new Date(0) })).toBe(false);
  expect(fresh({ checkpoint: "resume" })).toBe(false);
  expect(fresh({ status: "waiting_input" })).toBe(false);
  expect(fresh({ trigger: "routine" })).toBe(false);
});

describe("skipping already-compacted history rows", () => {
  it("uses the compaction cursor only for normal threads with a valid summary", () => {
    const compacted = {
      externalConversationId: null,
      historyCompactedUpToSeq: 149,
      historyCompactionSummary: "Earlier summary",
    };
    expect(compactedHistoryCursor(compacted, { routine: false, groupTurn: false })).toBe(149);
    expect(compactedHistoryCursor(compacted, { routine: true, groupTurn: false })).toBeUndefined();
    expect(compactedHistoryCursor(compacted, { routine: false, groupTurn: true })).toBeUndefined();
    expect(
      compactedHistoryCursor(compacted, { routine: false, groupTurn: false, inbound: true }),
    ).toBeUndefined();
    expect(
      compactedHistoryCursor(
        { ...compacted, externalConversationId: "team-chat" },
        { routine: false, groupTurn: false },
      ),
    ).toBeUndefined();
    expect(
      compactedHistoryCursor(
        { ...compacted, historyCompactionSummary: "   " },
        { routine: false, groupTurn: false },
      ),
    ).toBeUndefined();
    expect(
      compactedHistoryCursor(
        { ...compacted, historyCompactedUpToSeq: null },
        { routine: false, groupTurn: false },
      ),
    ).toBeUndefined();
  });

  it("verifies descending rows are contiguous immediately after the cursor", () => {
    expect(isContiguousAfterCursor([], 149)).toBe(true);
    expect(isContiguousAfterCursor([{ seq: 152 }, { seq: 151 }, { seq: 150 }], 149)).toBe(true);
    expect(isContiguousAfterCursor([{ seq: 152 }, { seq: 151 }], 149)).toBe(false);
    expect(isContiguousAfterCursor([{ seq: 153 }, { seq: 151 }, { seq: 150 }], 149)).toBe(false);
  });
});
