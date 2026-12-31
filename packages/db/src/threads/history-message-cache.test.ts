import { describe, expect, it } from "vitest";
import type { CachedHistoryMessage } from "./history-message-cache.js";
import { HistoryMessageLru, historyMessageCacheFor } from "./history-message-cache.js";

function sampleMessage(
  id: string,
  overrides: Partial<CachedHistoryMessage> = {},
): CachedHistoryMessage {
  return {
    id,
    threadId: "thread-1",
    seq: 1,
    role: "bot",
    botId: "bot-1",
    runId: "run-1",
    blocks: [{ kind: "text", text: "hello" }],
    authorUserId: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    replyToMessageId: null,
    replyQuote: null,
    replyQuotes: null,
    replyTo: null,
    clientNonce: null,
    steeringMessages: [],
    toolHistory: '{"steps":[]}',
    runStatus: null,
    ...overrides,
  };
}

describe("HistoryMessageLru", () => {
  it("invalidates when message or reply xmin changes and reuses full entries when toolHistory is omitted", () => {
    const lru = new HistoryMessageLru();
    const row = sampleMessage("m-1");
    lru.setMessage("thread-1", "100", "50", true, row);

    expect(lru.getMessage("thread-1", "m-1", "100", "50", true)).toEqual(row);
    expect(lru.getMessage("thread-1", "m-1", "101", "50", true)).toBeUndefined();
    expect(lru.getMessage("thread-1", "m-1", "100", "51", true)).toBeUndefined();
    expect(lru.getMessage("thread-2", "m-1", "100", "50", true)).toBeUndefined();
    expect(lru.getMessage("thread-1", "m-1", "100", "50", false)).toEqual({
      ...row,
      toolHistory: null,
    });

    const withStatus = sampleMessage("m-2", { runStatus: "running" });
    lru.setMessage("thread-1", "200", null, true, withStatus);
    expect(lru.getMessage("thread-1", "m-2", "200", null, true)?.runStatus).toBeNull();
  });

  it("evicts least recently used messages when exceeding count or byte caps", () => {
    const lru = new HistoryMessageLru(2, 100_000);
    lru.setMessage("thread-1", "1", null, true, sampleMessage("m-1"));
    lru.setMessage("thread-1", "2", null, true, sampleMessage("m-2"));
    // Touch m-1 so m-2 becomes oldest.
    expect(lru.getMessage("thread-1", "m-1", "1", null, true)?.id).toBe("m-1");
    lru.setMessage("thread-1", "3", null, true, sampleMessage("m-3"));

    expect(lru.getMessage("thread-1", "m-2", "2", null, true)).toBeUndefined();
    expect(lru.getMessage("thread-1", "m-1", "1", null, true)?.id).toBe("m-1");
    expect(lru.getMessage("thread-1", "m-3", "3", null, true)?.id).toBe("m-3");
  });

  it("caches immutable run owners with LRU eviction", () => {
    const lru = new HistoryMessageLru(10, 100_000, 2);
    lru.setRunOwner("run-1", "user-1");
    lru.setRunOwner("run-2", "user-2");
    expect(lru.getRunOwner("run-1")).toBe("user-1");
    lru.setRunOwner("run-3", "user-3");

    expect(lru.getRunOwner("run-2")).toBeUndefined();
    expect(lru.getRunOwner("run-1")).toBe("user-1");
    expect(lru.getRunOwner("run-3")).toBe("user-3");
  });

  it("skips transaction clients and mocks without content encryption", () => {
    const ring = {};
    const rootClient = {
      $transaction: () => undefined,
      $contentEncryption: () => ({ ring }),
    };
    const txClient = { $contentEncryption: () => ({ ring }) };

    expect(historyMessageCacheFor(txClient)).toBeUndefined();
    expect(historyMessageCacheFor({ $transaction: () => undefined })).toBeUndefined();
    const first = historyMessageCacheFor(rootClient);
    expect(first).toBeInstanceOf(HistoryMessageLru);
    expect(historyMessageCacheFor(rootClient)).toBe(first);
  });
});
