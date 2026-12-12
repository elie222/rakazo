import type { AdapterContext, MessagingPlatformDescriptor } from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
import { getLogger } from "@rakazo/logging";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMessagingReceipts } from "./messaging-receipts.js";

const SLACK_THREAD = "slack:C1:1700000000.000100";
const SLACK_HANDLE = "1700000000.000100";

function fakeMessaging({ workingStatus = false } = {}) {
  const platforms: MessagingPlatformDescriptor[] = [
    {
      provider: "slack",
      capabilities: { direct: true, groups: true, receipt: "reaction", workingStatus },
    },
    { provider: "sendblue", capabilities: { direct: true, groups: true, receipt: "typing" } },
    { provider: "telegram", capabilities: { direct: true, groups: true, receipt: null } },
  ];
  return {
    platforms: () => platforms,
    acknowledge: vi.fn(
      async (_threadId: string, _handle: string, _context: AdapterContext) => undefined,
    ),
    setWorkingStatus: vi.fn(
      async (_threadId: string, _working: boolean, _context: AdapterContext) => true,
    ),
  };
}

function workingUpdates(messaging: ReturnType<typeof fakeMessaging>) {
  return messaging.setWorkingStatus.mock.calls.map(([, working]) => working);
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

  it("reacts only once the reply is a minute late", async () => {
    const messaging = fakeMessaging();
    createMessagingReceipts(messaging).acknowledge(SLACK_THREAD, SLACK_HANDLE, unhandled);

    await vi.advanceTimersByTimeAsync(59_999);
    expect(messaging.acknowledge.mock.calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(
      messaging.acknowledge.mock.calls.map(([threadId, handle]) => [threadId, handle]),
    ).toEqual([[SLACK_THREAD, SLACK_HANDLE]]);
  });

  it("does not react when the reply already went out", async () => {
    const messaging = fakeMessaging();
    const receipts = createMessagingReceipts(messaging);
    receipts.acknowledge(SLACK_THREAD, SLACK_HANDLE, async () => true);
    receipts.acknowledge("slack:C1:1700000000.000200", "1700000000.000200", unhandled);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(
      messaging.acknowledge.mock.calls.map(([threadId, handle]) => [threadId, handle]),
    ).toEqual([["slack:C1:1700000000.000200", "1700000000.000200"]]);
  });

  it("keeps delayed reactions on workspace-scoped Slack messages", async () => {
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
    receipts.acknowledge("slack:C1:1700000000.000300", "1700000000.000300", unhandled);
    receipts.stop();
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
    expect(error.mock.calls.map(([, cause]) => (cause as Error).message)).toEqual([
      "missing_scope",
      "missing_scope",
      "database unavailable",
    ]);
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

  it("shows the bot working past Slack's two-minute expiry and clears it once handled", async () => {
    const messaging = fakeMessaging({ workingStatus: true });
    let handled = false;
    createMessagingReceipts(messaging).acknowledge(SLACK_THREAD, SLACK_HANDLE, async () => handled);

    await vi.advanceTimersByTimeAsync(0);
    expect(workingUpdates(messaging)).toEqual([true]);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(workingUpdates(messaging)).toEqual([true, true, true]);
    expect(messaging.setWorkingStatus).toHaveBeenCalledWith(SLACK_THREAD, true, expect.anything());
    // The status sits beside the delayed reaction, which still marks a late reply.
    expect(messaging.acknowledge).toHaveBeenCalledTimes(1);

    handled = true;
    await vi.advanceTimersByTimeAsync(180_000);
    expect(workingUpdates(messaging)).toEqual([true, true, true, false]);
  });

  it("stops showing the bot working after an hour without a reply", async () => {
    const messaging = fakeMessaging({ workingStatus: true });
    createMessagingReceipts(messaging).acknowledge(SLACK_THREAD, SLACK_HANDLE, unhandled);

    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
    expect(workingUpdates(messaging).at(-1)).toBe(false);
    expect(workingUpdates(messaging)).toHaveLength(61);
  });

  it("does not refresh a status the thread has no place for", async () => {
    const messaging = fakeMessaging({ workingStatus: true });
    messaging.setWorkingStatus.mockResolvedValue(false);
    const handled = vi.fn(unhandled);
    createMessagingReceipts(messaging).acknowledge("slack:D1:", SLACK_HANDLE, handled);

    await vi.advanceTimersByTimeAsync(61_000);
    const checks = handled.mock.calls.length;
    await vi.advanceTimersByTimeAsync(180_000);
    expect(workingUpdates(messaging)).toEqual([true]);
    expect(handled).toHaveBeenCalledTimes(checks);
  });

  it("shows nothing for a message already answered", async () => {
    const messaging = fakeMessaging({ workingStatus: true });
    createMessagingReceipts(messaging).acknowledge(SLACK_THREAD, SLACK_HANDLE, async () => true);

    await vi.advanceTimersByTimeAsync(180_000);
    expect(workingUpdates(messaging)).toEqual([]);
  });

  it("clears a status set just as the reply went out", async () => {
    const messaging = fakeMessaging({ workingStatus: true });
    const handled = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);
    createMessagingReceipts(messaging).acknowledge(SLACK_THREAD, SLACK_HANDLE, handled);

    await vi.advanceTimersByTimeAsync(0);
    expect(workingUpdates(messaging)).toEqual([true, false]);
  });

  it("keeps the status for a thread's other unanswered message", async () => {
    const messaging = fakeMessaging({ workingStatus: true });
    const receipts = createMessagingReceipts(messaging);
    let firstHandled = false;
    let secondHandled = false;
    receipts.acknowledge(SLACK_THREAD, SLACK_HANDLE, async () => firstHandled);
    receipts.acknowledge(SLACK_THREAD, "1700000000.000200", async () => secondHandled);
    await vi.advanceTimersByTimeAsync(0);

    firstHandled = true;
    await vi.advanceTimersByTimeAsync(60_000);
    // The first reply cleared the thread's status; the other message shows it again.
    expect(workingUpdates(messaging)).not.toContain(false);

    secondHandled = true;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(workingUpdates(messaging).at(-1)).toBe(false);
  });

  it("stops refreshing a working status that failed, and clears it in case it landed late", async () => {
    const error = vi.spyOn(getLogger(), "error");
    const messaging = fakeMessaging({ workingStatus: true });
    messaging.setWorkingStatus.mockRejectedValue(new Error("timed out"));
    createMessagingReceipts(messaging).acknowledge(SLACK_THREAD, SLACK_HANDLE, unhandled);

    await vi.advanceTimersByTimeAsync(180_000);
    expect(workingUpdates(messaging)).toEqual([true, false]);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it("writes and schedules nothing for a check still in flight when the receipts stop", async () => {
    const messaging = fakeMessaging({ workingStatus: true });
    const receipts = createMessagingReceipts(messaging);
    let hold: Promise<boolean> | undefined;
    receipts.acknowledge(SLACK_THREAD, SLACK_HANDLE, () => hold ?? unhandled());
    await vi.advanceTimersByTimeAsync(0);
    const check = deferred<boolean>();
    hold = check.promise;
    await vi.advanceTimersByTimeAsync(60_000);

    receipts.stop();
    check.resolve(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(workingUpdates(messaging)).toEqual([true]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("sends a thread's status updates in order, each as the thread stands", async () => {
    const messaging = fakeMessaging({ workingStatus: true });
    const receipts = createMessagingReceipts(messaging);
    let firstHandled = false;
    let secondHandled = false;
    receipts.acknowledge(SLACK_THREAD, SLACK_HANDLE, async () => firstHandled);
    receipts.acknowledge(SLACK_THREAD, "1700000000.000200", async () => secondHandled);
    await vi.advanceTimersByTimeAsync(0);
    const sent: boolean[] = [];
    // The next write is slow, so an unordered one sent after it would land first.
    const slow = deferred();
    messaging.setWorkingStatus.mockImplementationOnce(async (_thread, working) => {
      await slow.promise;
      sent.push(working);
      return true;
    });
    messaging.setWorkingStatus.mockImplementation(async (_thread, working) => {
      sent.push(working);
      return true;
    });

    firstHandled = true;
    secondHandled = true;
    await vi.advanceTimersByTimeAsync(61_000);
    slow.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.at(-1)).toBe(false);
  });

  it("starts the send timeout when the delayed reaction goes out", async () => {
    // Fake timers leave AbortSignal.timeout on the real clock, so route it
    // through the fake one to make an already-expired signal observable.
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), ms);
      return controller.signal;
    });
    const messaging = fakeMessaging();
    createMessagingReceipts(messaging).acknowledge(SLACK_THREAD, SLACK_HANDLE, unhandled);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(messaging.acknowledge.mock.calls[0]![2].signal.aborted).toBe(false);
  });
});
