import type { MessageBlock } from "@rakazo/contracts";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { groupVoiceChats } from "../calls/voice-chat-groups.js";
import { deferred, flush } from "../primitives/async.test-support.js";
import { messageUnreadFor } from "./message-replies.js";
import type { ReadBoundary } from "./unread-divider.js";
import {
  canMarkMessageUnread,
  createChatQueues,
  createSerialQueue,
  executeUnreadJump,
  isUnreadJumpCurrent,
  resolveUnreadWindow,
  settleReadBoundary,
  unreadDividerMessageId,
  unreadJumpTarget,
  voiceChatHoldsMessage,
} from "./unread-divider.js";

const thread = [
  { id: "m0", role: "bot", seq: 0 },
  { id: "m1", role: "user", seq: 1 },
  { id: "m2", role: "user", seq: 2 },
  { id: "m3", role: "bot", seq: 3 },
  { id: "m4", role: "bot", seq: 4 },
];

describe("unreadDividerMessageId", () => {
  it("sits above the first bot message after the read cursor, skipping the user's own", () => {
    expect(unreadDividerMessageId(thread, 0, null)).toBe("m3");
    expect(unreadDividerMessageId(thread, 3, null)).toBe("m4");
  });

  it("shows nothing when nothing was unread or only the user wrote since", () => {
    expect(unreadDividerMessageId(thread, null, null)).toBeNull();
    expect(unreadDividerMessageId(thread, 4, null)).toBeNull();
    expect(unreadDividerMessageId(thread.slice(0, 3), 0, null)).toBeNull();
  });

  it("starts at another member's message in a shared chat, never the viewer's own", () => {
    const shared = [
      { id: "m0", role: "bot", seq: 0 },
      { id: "m1", role: "user", seq: 1, author: { id: "user-b", name: "Bea" } },
      { id: "m2", role: "user", seq: 2, author: { id: "user-a", name: "Ada" } },
      { id: "m3", role: "bot", seq: 3 },
    ];
    expect(unreadDividerMessageId(shared, 0, null, "user-a")).toBe("m1");
    expect(unreadDividerMessageId(shared, 0, null, "user-b")).toBe("m2");
    expect(unreadDividerMessageId(shared, 1, null, "user-b")).toBe("m2");
    expect(unreadDividerMessageId(shared, 1, null, "user-a")).toBe("m3");
  });

  it("shows nothing above the start of a chat never read", () => {
    expect(unreadDividerMessageId(thread, -1, null)).toBeNull();
    expect(unreadDividerMessageId(thread.slice(1), -1, null)).toBe("m3");
  });

  it("ignores rows without a seq, such as live progress", () => {
    expect(unreadDividerMessageId([{ id: "progress:run", role: "bot" }, ...thread], 2, null)).toBe(
      "m3",
    );
  });

  it("waits while an unloaded older page could hold the first unread message", () => {
    const latestPage = thread.slice(3);
    expect(unreadDividerMessageId(latestPage, 0, 3)).toBeNull();
    expect(unreadDividerMessageId(latestPage, 2, 3)).toBe("m3");
    expect(unreadDividerMessageId(latestPage, 2, null)).toBeNull();
  });

  it("doesn't wait when the loaded page starts with a hidden message right after the cursor", () => {
    // The page starts at seq 50, a hidden tool message; only the reply at 51 is visible.
    expect(unreadDividerMessageId([{ id: "m51", role: "bot", seq: 51 }], 49, 50)).toBe("m51");
  });
});

describe("voiceChatHoldsMessage", () => {
  it("finds the first unread reply inside a voice card that starts with the user's turn", () => {
    const messages = [
      { id: "m1", role: "user", seq: 1, callId: "call-1", runId: "run-1", blocks: [] },
      { id: "m2", role: "bot", seq: 2, runId: "run-1", blocks: [] },
    ];
    const [card] = groupVoiceChats(messages);
    const dividerId = unreadDividerMessageId(messages, 1, null);
    expect(card?.kind).toBe("voiceChat");
    expect(card?.kind === "voiceChat" && card.messages[0]?.id === dividerId).toBe(false);
    expect(card?.kind === "voiceChat" && voiceChatHoldsMessage(card, dividerId)).toBe(true);
    expect(card?.kind === "voiceChat" && voiceChatHoldsMessage(card, null)).toBe(false);
  });
});

describe("settleReadBoundary", () => {
  it("keeps the first answer of the open visit", () => {
    const first = settleReadBoundary(null, 1, { visit: 1, seq: 3 });
    expect(first).toEqual({ visit: 1, seq: 3 });
    expect(settleReadBoundary(first, 1, { visit: 1, seq: null })).toBe(first);
  });

  it("drops a late answer from a chat the user has left", () => {
    // Open A (visit 1), switch to B (visit 2), B answers, then A's slow answer arrives.
    const b = settleReadBoundary(null, 2, { visit: 2, seq: 7 });
    expect(settleReadBoundary(b, 2, { visit: 1, seq: 3 })).toEqual({ visit: 2, seq: 7 });
    expect(settleReadBoundary(null, 2, { visit: 1, seq: 3 })).toBeNull();
  });
});

describe("createSerialQueue", () => {
  it("answers in the order tasks were queued, even when a later one is faster", async () => {
    const inOrder = createSerialQueue();
    const answered: string[] = [];
    const releaseOpening = deferred<string>();
    const opening = inOrder(() => releaseOpening.promise).then((value) => answered.push(value));
    const live = inOrder(async () => "live").then((value) => answered.push(value));
    await Promise.resolve();
    expect(answered).toEqual([]);
    releaseOpening.resolve("opening");
    await Promise.all([opening, live]);
    expect(answered).toEqual(["opening", "live"]);
  });

  it("keeps going after a task fails", async () => {
    const inOrder = createSerialQueue();
    const failed = inOrder(async () => {
      throw new Error("offline");
    });
    await expect(failed).rejects.toThrow("offline");
    await expect(inOrder(async () => 4)).resolves.toBe(4);
  });

  it("moves on when a task hangs past the wait cap", async () => {
    const inOrder = createSerialQueue(20);
    void inOrder(() => new Promise<never>(() => undefined));
    await expect(inOrder(async () => "next")).resolves.toBe("next");
  });

  it("gives each hanging task its own wait cap after it starts", async () => {
    vi.useFakeTimers();
    try {
      const inOrder = createSerialQueue();
      const started: number[] = [];
      for (const id of [1, 2]) {
        void inOrder(() => {
          started.push(id);
          return new Promise<never>(() => undefined);
        });
      }
      const last = inOrder(async () => started.push(3));

      await vi.advanceTimersByTimeAsync(10_000);
      expect(started).toEqual([1, 2]);
      await vi.advanceTimersByTimeAsync(9_999);
      expect(started).toEqual([1, 2]);
      await vi.advanceTimersByTimeAsync(1);
      await last;
      expect(started).toEqual([1, 2, 3]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("createChatQueues", () => {
  it("keeps one chat's reads in order without holding up another chat", async () => {
    const inOrder = createChatQueues();
    const answered: string[] = [];
    const releaseA = deferred<string>();
    const openingA = inOrder("bot:a", () => releaseA.promise).then((value) => answered.push(value));
    const liveA = inOrder("bot:a", async () => "a2").then((value) => answered.push(value));
    await inOrder("bot:b", async () => "b1").then((value) => answered.push(value));
    expect(answered).toEqual(["b1"]);
    releaseA.resolve("a1");
    await Promise.all([openingA, liveA]);
    expect(answered).toEqual(["b1", "a1", "a2"]);
  });
});

describe("canMarkMessageUnread", () => {
  it("offers any sent message, the user's own included, but not live rows", () => {
    expect(canMarkMessageUnread({ id: "message-1" })).toBe(true);
    expect(canMarkMessageUnread({ id: "progress:run-1" })).toBe(false);
    expect(canMarkMessageUnread({ id: "subagent:agent-1" })).toBe(false);
    // The divider then starts at the first reply after the user's own message.
    expect(
      unreadDividerMessageId(
        [
          { id: "m1", role: "user", seq: 1 },
          { id: "m2", role: "bot", seq: 2 },
        ],
        0,
        null,
      ),
    ).toBe("m2");
  });
});

describe("marking unread through a chat's read queue", () => {
  it("keeps a later read behind mark-unread after an earlier read times out", async () => {
    vi.useFakeTimers();
    try {
      const inOrder = createChatQueues();
      const started: string[] = [];
      let unread = false;
      let finishMarkUnread!: () => void;
      void inOrder("bot:a", () => {
        started.push("opening");
        return new Promise<never>(() => undefined);
      });
      const mark = inOrder("bot:a", () => {
        started.push("mark-unread");
        return new Promise<void>((resolve) => {
          finishMarkUnread = () => {
            unread = true;
            resolve();
          };
        });
      });
      const read = inOrder("bot:a", async () => {
        started.push("read");
        unread = false;
      });

      await vi.advanceTimersByTimeAsync(10_000);
      expect(started).toEqual(["opening", "mark-unread"]);
      finishMarkUnread();
      await Promise.all([mark, read]);
      expect(started).toEqual(["opening", "mark-unread", "read"]);
      expect(unread).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lands after a read already in flight, and a read still queued skips while held", async () => {
    const inOrder = createChatQueues();
    let unread = false;
    let held = false;
    let finishRead!: () => void;
    // An automatic read is already on its way when the user marks a message unread.
    const inFlight = inOrder(
      "bot:a",
      () =>
        new Promise<void>((resolve) => {
          finishRead = () => {
            unread = false;
            resolve();
          };
        }),
    );
    // Another automatic read was queued; it checks the hold when its turn comes.
    const queued = inOrder("bot:a", async () => {
      if (!held) unread = false;
    });
    held = true;
    const mark = inOrder("bot:a", async () => {
      unread = true;
    });
    // The queue starts the read on the next tick; finish it once it has started.
    await flush();
    finishRead();
    await Promise.all([inFlight, queued, mark]);
    expect(unread).toBe(true);
  });
});

describe("unreadDividerMessageId properties", () => {
  const row = fc.record(
    {
      role: fc.constantFrom("bot", "user"),
      author: fc.constantFrom({ id: "me", name: "Ada" }, { id: "them", name: "Bea" }),
      live: fc.boolean(),
      gap: fc.integer({ min: 1, max: 3 }),
    },
    { requiredKeys: ["role", "live", "gap"] },
  );
  const chat = fc.array(row, { maxLength: 12 }).map((rows) => {
    let seq = 0;
    return rows.map(({ live, gap, ...message }, index) => {
      if (!live) seq += gap;
      return { id: `m${index}`, ...message, ...(live ? {} : { seq }) };
    });
  });
  const readUpTo = fc.integer({ min: -1, max: 40 });
  const meId = fc.constantFrom(undefined, "me");

  it("sits above the first unread message after the read boundary, or nowhere", () => {
    fc.assert(
      fc.property(
        chat,
        fc.option(readUpTo, { nil: null }),
        fc.option(fc.nat(40), { nil: null }),
        meId,
        (messages, read, olderCursor, meId) => {
          const unread = messages.filter(
            (message) =>
              read !== null &&
              message.seq !== undefined &&
              message.seq > read &&
              messageUnreadFor(message, meId),
          );
          const divider = unreadDividerMessageId(messages, read, olderCursor, meId);
          const olderPagePending = olderCursor !== null && read !== null && olderCursor > read + 1;
          const startsChat = olderCursor === null && unread[0] === messages[0];
          expect(divider).toBe(unread[0] && !olderPagePending && !startsChat ? unread[0].id : null);
        },
      ),
      { seed: 42, numRuns: 200 },
    );
  });

  it("never moves earlier when more has been read, and stays put as later messages arrive", () => {
    fc.assert(
      fc.property(
        chat,
        readUpTo,
        fc.nat(5),
        fc.nat(12),
        meId,
        (messages, read, more, shown, meId) => {
          const position = (id: string | null) => messages.findIndex((m) => m.id === id);
          const divider = unreadDividerMessageId(messages, read, null, meId);
          const later = unreadDividerMessageId(messages, read + more, null, meId);
          if (later !== null) expect(position(later)).toBeGreaterThanOrEqual(position(divider));
          const earlier = unreadDividerMessageId(messages.slice(0, shown), read, null, meId);
          if (earlier !== null) expect(divider).toBe(earlier);
        },
      ),
      { seed: 42, numRuns: 200 },
    );
  });
});

describe("settleReadBoundary properties", () => {
  const answer = fc.record({
    visit: fc.integer({ min: 1, max: 4 }),
    seq: fc.option(fc.nat(50), { nil: null }),
  });

  it("settles on the first answer of the open visit wherever answers from other visits arrive", () => {
    fc.assert(
      fc.property(
        fc.array(answer, { maxLength: 10 }),
        fc.integer({ min: 1, max: 4 }),
        (answers, openVisit) => {
          const settled = answers.reduce<ReadBoundary | null>(
            (current, next) => settleReadBoundary(current, openVisit, next),
            null,
          );
          expect(settled).toEqual(answers.find((next) => next.visit === openVisit) ?? null);
        },
      ),
      { seed: 42, numRuns: 200 },
    );
  });

  it("never replaces the open visit's boundary or returns to an earlier visit as chats open in turn", () => {
    fc.assert(
      fc.property(
        fc.array(fc.record({ opensNext: fc.boolean(), answer }), { maxLength: 15 }),
        (steps) => {
          let openVisit = 1;
          let boundary: ReadBoundary | null = null;
          for (const step of steps) {
            if (step.opensNext) openVisit += 1;
            const settled = settleReadBoundary(boundary, openVisit, step.answer);
            if (boundary?.visit === openVisit) expect(settled).toBe(boundary);
            expect(settled?.visit ?? 0).toBeGreaterThanOrEqual(boundary?.visit ?? 0);
            expect(settled?.visit ?? 0).toBeLessThanOrEqual(openVisit);
            boundary = settled;
          }
        },
      ),
      { seed: 42, numRuns: 200 },
    );
  });
});

describe("unreadJumpTarget", () => {
  it("points at the first unread message on the current page, including seq 0 when readUpToSeq is -1", () => {
    expect(unreadJumpTarget(thread, 0, null)).toEqual({ kind: "message", messageId: "m3" });
    expect(unreadJumpTarget(thread, -1, null)).toEqual({ kind: "message", messageId: "m0" });
    expect(unreadJumpTarget(thread, 4, null)).toEqual({ kind: "none" });
    expect(unreadJumpTarget(thread, null, 10)).toEqual({ kind: "none" });
  });

  it("points at an unloaded older page with a non-negative seq when olderCursor > readUpToSeq + 1", () => {
    const latestPage = thread.slice(3);
    expect(unreadJumpTarget(latestPage, 0, 3)).toEqual({ kind: "older-page", seq: 1 });
    expect(unreadJumpTarget(latestPage, -1, 3)).toEqual({ kind: "older-page", seq: 0 });
    expect(unreadJumpTarget(latestPage, 2, 3)).toEqual({ kind: "message", messageId: "m3" });
  });

  it("skips the viewer's own messages in a shared chat", () => {
    const shared = [
      { id: "m0", role: "bot", seq: 0 },
      { id: "m1", role: "user", seq: 1, author: { id: "me", name: "Ada" } },
      { id: "m2", role: "user", seq: 2, author: { id: "them", name: "Bea" } },
    ];
    expect(unreadJumpTarget(shared, 0, null, "me")).toEqual({ kind: "message", messageId: "m2" });
    expect(unreadJumpTarget(shared, 0, null, "them")).toEqual({
      kind: "message",
      messageId: "m1",
    });
  });
});

describe("resolveUnreadWindow", () => {
  type TestMsg = { id: string; role: "bot" | "user"; seq: number; hidden?: boolean };
  const msg = (seq: number, role: "bot" | "user" = "bot", hidden = false): TestMsg => ({
    id: `m${seq}`,
    role,
    seq,
    hidden,
  });
  const latest = (seqs: number[]) => ({
    threadId: "t1",
    messages: seqs.map((seq) => msg(seq)),
    olderCursor: seqs[0] ?? null,
  });

  it("opens around readUpToSeq + 1 in one fetch when the first unread message is in-page", async () => {
    const fetchAround = vi.fn(async (_seq: number) => ({
      threadId: "t1",
      messages: [msg(8), msg(9, "user"), msg(10, "user"), msg(11, "bot"), msg(12, "bot")],
      olderCursor: 8,
      coveredThroughSeq: 12,
    }));
    const result = await resolveUnreadWindow({
      latest: latest([50, 51, 52]),
      readUpToSeq: 9,
      fetchAround,
      visibleMessages: (messages) => messages.filter((m) => !m.hidden),
    });
    expect(fetchAround).toHaveBeenCalledWith(10);
    expect(result.messageId).toBe("m11");
    expect(result.window?.newerCursor).toBe(12);
    expect(result.window?.snapshot.olderCursor).toBe(8);
  });

  it("probes forward across hidden/own runs while preserving olderCursor <= readUpToSeq + 1", async () => {
    const fetchAround = vi
      .fn()
      .mockResolvedValueOnce({
        threadId: "t1",
        messages: [msg(5), msg(10, "user"), msg(11, "bot", true), msg(12, "bot", true)],
        olderCursor: 5,
        coveredThroughSeq: 15,
      })
      .mockResolvedValueOnce({
        threadId: "t1",
        messages: [msg(16, "bot", true), msg(17, "bot", false)],
        olderCursor: 16,
        coveredThroughSeq: 20,
      });
    const result = await resolveUnreadWindow({
      latest: latest([50, 51]),
      readUpToSeq: 9,
      fetchAround,
      visibleMessages: (messages) => messages.filter((m) => !m.hidden),
    });
    expect(fetchAround.mock.calls.map(([seq]) => seq)).toEqual([10, 16]);
    expect(result.messageId).toBe("m17");
    expect(result.window?.snapshot.olderCursor).toBe(5);
    expect(result.window?.newerCursor).toBe(17);
  });

  it("falls back to the first visible own message after readUpToSeq when none is unread", async () => {
    const fetchAround = vi.fn(async () => ({
      threadId: "t1",
      messages: [msg(5), msg(10, "user"), msg(11, "user")],
      olderCursor: 5,
      coveredThroughSeq: 11,
    }));
    const result = await resolveUnreadWindow({
      latest: {
        threadId: "t1",
        messages: [msg(10, "user"), msg(11, "user")],
        olderCursor: 5,
      },
      readUpToSeq: 9,
      fetchAround,
      visibleMessages: (messages) => messages.filter((m) => !m.hidden),
    });
    expect(result.messageId).toBe("m10");
    expect(result.window?.newerCursor).toBeNull();
  });

  it("returns null gracefully when no visible message exists after readUpToSeq", async () => {
    const fetchAround = vi.fn(async () => ({
      threadId: "t1",
      messages: [msg(5), msg(10, "bot", true)],
      olderCursor: 5,
      coveredThroughSeq: 10,
    }));
    const result = await resolveUnreadWindow({
      latest: {
        threadId: "t1",
        messages: [msg(5), msg(10, "bot", true)],
        olderCursor: null,
      },
      readUpToSeq: 9,
      fetchAround,
      visibleMessages: (messages) => messages.filter((m) => !m.hidden),
    });
    expect(result).toEqual({ status: "empty", window: null, messageId: null });
  });

  it("clamps readUpToSeq = -1 to probe seq 0 and handles empty seq gaps", async () => {
    const fetchAround = vi
      .fn()
      .mockResolvedValueOnce({
        threadId: "t1",
        messages: [],
        olderCursor: null,
        coveredThroughSeq: 10,
      })
      .mockResolvedValueOnce({
        threadId: "t1",
        messages: [msg(11, "bot")],
        olderCursor: null,
        coveredThroughSeq: 15,
      });
    const result = await resolveUnreadWindow({
      latest: latest([50, 51]),
      readUpToSeq: -1,
      fetchAround,
      visibleMessages: (messages) => messages,
    });
    expect(fetchAround.mock.calls.map(([seq]) => seq)).toEqual([0, 11]);
    expect(result.messageId).toBe("m11");
  });

  it("returns exhausted progress instead of corrupting olderCursor when an empty gap hits maxProbes before latest", async () => {
    const fetchAround = vi.fn(async (seq: number) => ({
      threadId: "t1",
      messages: [],
      olderCursor: seq > 5 ? seq - 5 : null,
      coveredThroughSeq: seq + 10,
    }));
    const result = await resolveUnreadWindow({
      latest: latest([150, 151]),
      readUpToSeq: 10,
      fetchAround,
      visibleMessages: (messages) => messages,
      maxProbes: 2,
    });
    expect(result).toMatchObject({
      status: "exhausted",
      window: null,
      messageId: null,
      nextProbeSeq: 44,
    });
  });

  it("preserves progress instead of returning an unverified fallback when unread lies beyond maxProbes", async () => {
    const pages = new Map<
      number,
      { threadId: string; messages: TestMsg[]; olderCursor: number; coveredThroughSeq: number }
    >([
      [
        10,
        {
          threadId: "t1",
          messages: [msg(5), msg(10, "user")],
          olderCursor: 5,
          coveredThroughSeq: 19,
        },
      ],
      [
        20,
        {
          threadId: "t1",
          messages: [msg(20, "user")],
          olderCursor: 10,
          coveredThroughSeq: 29,
        },
      ],
      [
        30,
        {
          threadId: "t1",
          messages: [msg(30, "user")],
          olderCursor: 20,
          coveredThroughSeq: 39,
        },
      ],
      [
        40,
        {
          threadId: "t1",
          messages: [msg(40, "bot")],
          olderCursor: 30,
          coveredThroughSeq: 49,
        },
      ],
    ]);
    const fetchAround = vi.fn(async (seq: number) => pages.get(seq) ?? null);
    const first = await resolveUnreadWindow({
      latest: latest([100, 101]),
      readUpToSeq: 9,
      fetchAround,
      visibleMessages: (messages) => messages.filter((m) => !m.hidden),
      maxProbes: 2,
    });
    expect(fetchAround.mock.calls.map(([seq]) => seq)).toEqual([10, 20, 30]);
    expect(first.status).toBe("exhausted");
    expect(first.messageId).toBeNull();
    if (first.status !== "exhausted") throw new Error("expected exhausted");
    expect(first.nextProbeSeq).toBe(40);
    expect(first.window?.snapshot.olderCursor).toBe(5);
    expect(first.window?.newerCursor).toBe(30);

    const resumed = await resolveUnreadWindow({
      latest: latest([100, 101]),
      readUpToSeq: 9,
      fetchAround,
      visibleMessages: (messages) => messages.filter((m) => !m.hidden),
      maxProbes: 2,
      resume: first.progress,
    });
    expect(fetchAround.mock.calls.map(([seq]) => seq)).toEqual([10, 20, 30, 40]);
    expect(resumed.status).toBe("landed");
    expect(resumed.messageId).toBe("m40");
    expect(resumed.window?.snapshot.olderCursor).toBe(5);
    expect(resumed.window?.newerCursor).toBe(40);
  });

  it("falls back to a self-authored message only once resumed probing confirms the live end", async () => {
    const fetchAround = vi
      .fn()
      .mockResolvedValueOnce({
        threadId: "t1",
        messages: [msg(5), msg(10, "user")],
        olderCursor: 5,
        coveredThroughSeq: 19,
      })
      .mockResolvedValueOnce({
        threadId: "t1",
        messages: [msg(20, "user")],
        olderCursor: 10,
        coveredThroughSeq: 29,
      })
      .mockResolvedValueOnce({
        threadId: "t1",
        messages: [msg(30, "user")],
        olderCursor: 20,
        coveredThroughSeq: 50,
      });
    const live = {
      threadId: "t1",
      messages: [msg(50, "user"), msg(51, "user")],
      olderCursor: 50,
    };
    const first = await resolveUnreadWindow({
      latest: live,
      readUpToSeq: 9,
      fetchAround,
      visibleMessages: (messages) => messages,
      maxProbes: 1,
    });
    expect(first.status).toBe("exhausted");
    if (first.status !== "exhausted") throw new Error("expected exhausted");

    const second = await resolveUnreadWindow({
      latest: live,
      readUpToSeq: 9,
      fetchAround,
      visibleMessages: (messages) => messages,
      maxProbes: 1,
      resume: first.progress,
    });
    expect(second.status).toBe("landed");
    expect(second.messageId).toBe("m10");
    expect(second.window?.newerCursor).toBeNull();
  });

  it("clamps olderCursor to initialProbe when an empty gap reaches latest or lands on a later non-empty page", async () => {
    const reachedLatest = await resolveUnreadWindow({
      latest: latest([150, 151]),
      readUpToSeq: 10,
      fetchAround: vi.fn(async () => ({
        threadId: "t1",
        messages: [],
        olderCursor: null,
        coveredThroughSeq: 155,
      })),
      visibleMessages: (messages) => messages,
    });
    expect(reachedLatest.messageId).toBe("m150");
    expect(reachedLatest.window?.snapshot.olderCursor).toBe(11);
    expect(
      unreadDividerMessageId(
        reachedLatest.window!.snapshot.messages,
        10,
        reachedLatest.window!.snapshot.olderCursor,
      ),
    ).toBe("m150");

    const skippedEmpty = await resolveUnreadWindow({
      latest: latest([150, 151]),
      readUpToSeq: 19,
      fetchAround: vi
        .fn()
        .mockResolvedValueOnce({
          threadId: "t1",
          messages: [],
          olderCursor: 10,
          coveredThroughSeq: 30,
        })
        .mockResolvedValueOnce({
          threadId: "t1",
          messages: [msg(41, "bot")],
          olderCursor: 21,
          coveredThroughSeq: 45,
        }),
      visibleMessages: (messages) => messages,
    });
    expect(skippedEmpty.messageId).toBe("m41");
    expect(skippedEmpty.window?.snapshot.olderCursor).toBe(20);
    expect(
      unreadDividerMessageId(
        skippedEmpty.window!.snapshot.messages,
        19,
        skippedEmpty.window!.snapshot.olderCursor,
      ),
    ).toBe("m41");

    const neverReadSkippedEmpty = await resolveUnreadWindow({
      latest: latest([150, 151]),
      readUpToSeq: -1,
      fetchAround: vi
        .fn()
        .mockResolvedValueOnce({
          threadId: "t1",
          messages: [],
          olderCursor: null,
          coveredThroughSeq: 30,
        })
        .mockResolvedValueOnce({
          threadId: "t1",
          messages: [msg(41, "bot")],
          olderCursor: 21,
          coveredThroughSeq: 45,
        }),
      visibleMessages: (messages) => messages,
    });
    expect(neverReadSkippedEmpty.messageId).toBe("m41");
    expect(neverReadSkippedEmpty.window?.snapshot.olderCursor).toBeNull();
    expect(
      unreadDividerMessageId(
        neverReadSkippedEmpty.window!.snapshot.messages,
        -1,
        neverReadSkippedEmpty.window!.snapshot.olderCursor,
      ),
    ).toBeNull();
  });
});

describe("executeUnreadJump", () => {
  type RichMsg = { id: string; role: "bot" | "user"; seq: number; blocks: MessageBlock[] };
  type RichSnap = {
    threadId: string;
    cursor: number;
    olderCursor: number | null;
    messages: RichMsg[];
  };
  const msg = (seq: number, role: "bot" | "user" = "bot", text = `m${seq}`): RichMsg => ({
    id: `m${seq}`,
    role,
    seq,
    blocks: text ? [{ kind: "text", text }] : [],
  });

  it("checks epoch, generation, target, and optional validity in isUnreadJumpCurrent", () => {
    const state = { epoch: 1, jumpId: 2, botId: "b1", groupId: undefined as string | undefined };
    let valid = true;
    const guard = {
      epoch: 1,
      currentEpoch: () => state.epoch,
      jumpId: 2,
      currentJumpId: () => state.jumpId,
      target: { botId: "b1" },
      currentBotId: () => state.botId,
      currentGroupId: () => state.groupId,
      isValid: () => valid,
    };
    expect(isUnreadJumpCurrent(guard)).toBe(true);
    state.epoch = 2;
    expect(isUnreadJumpCurrent(guard)).toBe(false);
    state.epoch = 1;
    state.botId = "b2";
    expect(isUnreadJumpCurrent(guard)).toBe(false);
    state.botId = "b1";
    valid = false;
    expect(isUnreadJumpCurrent(guard)).toBe(false);
  });

  it("merges live tail updates on land and aborts when stillCurrent turns false mid-fetch", async () => {
    const initialSnap: RichSnap = {
      threadId: "t1",
      cursor: 100,
      olderCursor: 80,
      messages: [msg(80), msg(81)],
    };
    let liveSnap: RichSnap = initialSnap;
    const held = deferred<{
      threadId: string;
      olderCursor: number;
      coveredThroughSeq: number;
      messages: RichMsg[];
    }>();
    const pending = executeUnreadJump({
      readUpToSeq: 9,
      stillCurrent: () => true,
      fetchSnapshot: async () => structuredClone(initialSnap),
      fetchAround: async () => held.promise,
      getLiveSnapshot: () => liveSnap,
      visibleMessages: (messages) => messages.filter((m) => m.blocks.length > 0),
    });
    await flush();
    liveSnap = {
      ...initialSnap,
      cursor: 101,
      messages: [...initialSnap.messages, msg(82, "bot", "live")],
    };
    held.resolve({
      threadId: "t1",
      olderCursor: 5,
      coveredThroughSeq: 15,
      messages: [msg(5), msg(10, "bot", "unread")],
    });
    const result = await pending;
    expect(result.status).toBe("landed");
    if (result.status !== "landed") throw new Error("expected landed");
    expect(result.messageId).toBe("m10");
    expect(result.window.snapshot.cursor).toBe(101);
    expect(result.window.snapshot.messages.some((m) => m.id === "m82")).toBe(true);

    let current = true;
    const heldAbort = deferred<RichSnap>();
    const aborted = executeUnreadJump({
      readUpToSeq: 9,
      stillCurrent: () => current,
      fetchSnapshot: async () => heldAbort.promise,
      fetchAround: async () => null,
      getLiveSnapshot: () => liveSnap,
      visibleMessages: (messages) => messages,
    });
    current = false;
    heldAbort.resolve(initialSnap);
    await expect(aborted).resolves.toEqual({ status: "aborted" });
  });
});
