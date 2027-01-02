import type { AdapterContext, MessagingPlatformDescriptor } from "@rakazo/adapter-kit";
import { getLogger } from "@rakazo/logging";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMessagingReceipts } from "./messaging-receipts.js";

const SLACK_THREAD = "slack:C1:1700000000.000100";
const SLACK_HANDLE = "1700000000.000100";

function fakeMessaging() {
  const platforms: MessagingPlatformDescriptor[] = [
    { provider: "slack", capabilities: { direct: true, groups: true, receipt: "reaction" } },
    { provider: "sendblue", capabilities: { direct: true, groups: true, receipt: "typing" } },
    { provider: "telegram", capabilities: { direct: true, groups: true, receipt: null } },
  ];
  return {
    platforms: () => platforms,
    acknowledge: vi.fn(
      async (_threadId: string, _handle: string, _context: AdapterContext) => undefined,
    ),
    completeReceipt: vi.fn(
      async (_threadId: string, _handle: string, _context: AdapterContext) => undefined,
    ),
  };
}

const unhandled = async () => false;

describe("createMessagingReceipts", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("sends typing bubbles immediately", () => {
    const messaging = fakeMessaging();
    createMessagingReceipts(messaging).acknowledge("sendblue:dm-1", "h-1", unhandled);

    expect(
      messaging.acknowledge.mock.calls.map(([threadId, handle]) => [threadId, handle]),
    ).toEqual([["sendblue:dm-1", "h-1"]]);
  });

  it("reacts with eyes as soon as a Slack message is accepted", async () => {
    const messaging = fakeMessaging();
    createMessagingReceipts(messaging).acknowledge(SLACK_THREAD, SLACK_HANDLE, unhandled);

    await vi.advanceTimersByTimeAsync(0);
    expect(
      messaging.acknowledge.mock.calls.map(([threadId, handle]) => [threadId, handle]),
    ).toEqual([[SLACK_THREAD, SLACK_HANDLE]]);
    expect(messaging.completeReceipt).not.toHaveBeenCalled();
  });

  it("swaps eyes for white_check_mark once the reply has gone out", async () => {
    const messaging = fakeMessaging();
    let done = false;
    createMessagingReceipts(messaging).acknowledge(SLACK_THREAD, SLACK_HANDLE, async () => done);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(messaging.completeReceipt).not.toHaveBeenCalled();
    done = true;
    await vi.advanceTimersByTimeAsync(1_500);
    expect(
      messaging.completeReceipt.mock.calls.map(([threadId, handle]) => [threadId, handle]),
    ).toEqual([[SLACK_THREAD, SLACK_HANDLE]]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(messaging.completeReceipt).toHaveBeenCalledTimes(1);
  });

  it("swaps right after the eyes when the reply already went out", async () => {
    const messaging = fakeMessaging();
    createMessagingReceipts(messaging).acknowledge(SLACK_THREAD, SLACK_HANDLE, async () => true);

    await vi.advanceTimersByTimeAsync(1_500);
    expect(messaging.acknowledge).toHaveBeenCalledTimes(1);
    expect(messaging.completeReceipt).toHaveBeenCalledWith(
      SLACK_THREAD,
      SLACK_HANDLE,
      expect.anything(),
    );
  });

  it("does not watch typing receipts for completion", async () => {
    const messaging = fakeMessaging();
    createMessagingReceipts(messaging).acknowledge("sendblue:dm-1", "h-1", async () => true);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(messaging.completeReceipt).not.toHaveBeenCalled();
  });

  it("reacts on workspace-scoped Slack messages", async () => {
    const messaging = fakeMessaging();
    const threadId = "slack~installation-a:C1:1700000000.000100";
    const handle = "Ta:1700000000.000100";
    createMessagingReceipts(messaging).acknowledge(threadId, handle, unhandled);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(messaging.acknowledge).toHaveBeenCalledWith(threadId, handle, expect.anything());
  });

  it("sends nothing once stopped", async () => {
    const messaging = fakeMessaging();
    const receipts = createMessagingReceipts(messaging);
    receipts.acknowledge(SLACK_THREAD, SLACK_HANDLE, unhandled);
    let releaseCheck = () => {};
    receipts.acknowledge(
      "slack:C1:1700000000.000200",
      "1700000000.000200",
      () => new Promise((resolve) => (releaseCheck = () => resolve(false))),
    );
    await vi.advanceTimersByTimeAsync(60_000);
    messaging.acknowledge.mockClear();
    receipts.stop();
    receipts.acknowledge("slack:C1:1700000000.000300", "1700000000.000300", unhandled);
    releaseCheck();
    receipts.acknowledge("sendblue:dm-1", "h-1", unhandled);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(messaging.acknowledge).not.toHaveBeenCalled();
  });

  it("logs a failed receipt instead of throwing", async () => {
    const error = vi.spyOn(getLogger(), "error");
    const messaging = fakeMessaging();
    messaging.acknowledge.mockRejectedValue(new Error("missing_scope"));
    const receipts = createMessagingReceipts(messaging);
    receipts.acknowledge("sendblue:dm-1", "h-1", unhandled);
    receipts.acknowledge(SLACK_THREAD, SLACK_HANDLE, unhandled);
    receipts.acknowledge("slack:C1:1700000000.000200", "1700000000.000200", async () => {
      throw new Error("database unavailable");
    });

    await vi.advanceTimersByTimeAsync(60_000);
    const messages = error.mock.calls.map(([, cause]) => (cause as Error).message);
    expect(messages.filter((message) => message === "missing_scope")).toHaveLength(3);
    expect(messages).toContain("database unavailable");
  });

  it("sends nothing for platforms without a receipt", async () => {
    const messaging = fakeMessaging();
    const receipts = createMessagingReceipts(messaging);
    receipts.acknowledge("telegram:42", "7", unhandled);
    receipts.acknowledge("mystery:1", "1", unhandled);
    receipts.acknowledge("sendblue:dm-1", "h-1", unhandled);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(messaging.acknowledge.mock.calls.map(([threadId]) => threadId)).toEqual([
      "sendblue:dm-1",
    ]);
  });

  it("starts the send timeout when the reaction goes out", async () => {
    // Fake timers leave AbortSignal.timeout on the real clock, so route it
    // through the fake one to make an already-expired signal observable.
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), ms);
      return controller.signal;
    });
    const messaging = fakeMessaging();
    createMessagingReceipts(messaging).acknowledge(SLACK_THREAD, SLACK_HANDLE, unhandled);

    await vi.advanceTimersByTimeAsync(0);
    expect(messaging.acknowledge.mock.calls[0]![2].signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(messaging.acknowledge.mock.calls[0]![2].signal.aborted).toBe(true);
  });

  it("backs off completion checks while the answer is still out", async () => {
    const messaging = fakeMessaging();
    const handled = vi.fn(async () => false);
    createMessagingReceipts(messaging).acknowledge(SLACK_THREAD, SLACK_HANDLE, handled);

    // Checks at 1.5s, 4.5s, 10.5s, 22.5s, then every 30s once the delay is capped.
    await vi.advanceTimersByTimeAsync(1_499);
    expect(handled).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(handled).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_999);
    expect(handled).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(handled).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(handled).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(handled).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(24_000);
    expect(handled).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(handled).toHaveBeenCalledTimes(6);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(handled).toHaveBeenCalledTimes(7);
  });

  it("stops checking an unfinished receipt after its lifetime cap", async () => {
    const messaging = fakeMessaging();
    let done = false;
    const handled = vi.fn(async () => done);
    createMessagingReceipts(messaging).acknowledge(SLACK_THREAD, SLACK_HANDLE, handled);

    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    const checksAtCap = handled.mock.calls.length;
    // Backed off to one check per 30s, so half an hour is well under a fixed 1.5s poll.
    expect(checksAtCap).toBeGreaterThan(0);
    expect(checksAtCap).toBeLessThan(80);
    done = true;
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(handled).toHaveBeenCalledTimes(checksAtCap);
    expect(messaging.completeReceipt).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("still swaps the receipt when the answer goes out late but within the cap", async () => {
    const messaging = fakeMessaging();
    let done = false;
    createMessagingReceipts(messaging).acknowledge(SLACK_THREAD, SLACK_HANDLE, async () => done);

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    done = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(messaging.completeReceipt).toHaveBeenCalledTimes(1);
  });

  it("drops the oldest completion watch once too many are active", async () => {
    const messaging = fakeMessaging();
    const receipts = createMessagingReceipts(messaging);
    const oldest = vi.fn(async () => false);
    receipts.acknowledge(SLACK_THREAD, SLACK_HANDLE, oldest);
    const newer = vi.fn(async () => false);
    for (let i = 0; i < 1000; i++) {
      receipts.acknowledge(`slack:C1:1700000001.${String(i).padStart(6, "0")}`, `h-${i}`, newer);
    }

    await vi.advanceTimersByTimeAsync(1_500);
    expect(oldest).not.toHaveBeenCalled();
    expect(newer).toHaveBeenCalledTimes(1000);
  });
});
