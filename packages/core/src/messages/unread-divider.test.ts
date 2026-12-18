import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { groupVoiceChats } from "../calls/voice-chat-groups.js";
import { peerExchangeLines } from "../peers/peer-exchanges.js";
import { deferred, flush } from "../primitives/async.test-support.js";
import { reduceThreadSnapshot } from "../threads/thread-snapshot-events.js";
import {
  appendNewerThreadPage,
  leaveThreadWindow,
  openThreadWindow,
  threadWindowMessages,
} from "./message-pages.js";
import { messageUnreadFor } from "./message-replies.js";
import { foldPeerReplies } from "./message-visibility.js";
import type { ReadBoundary } from "./unread-divider.js";
import {
  canMarkMessageUnread,
  createChatQueues,
  createSerialQueue,
  hasVisibleMessageContent,
  isUnreadSubstantiveMessage,
  isVisibleTranscriptMessage,
  resolveFoldedMessageId,
  resolveUnreadJumpPill,
  settleReadBoundary,
  unreadDividerMessageId,
  voiceChatHoldsMessage,
  withResolvedFirstUnread,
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

  it("starts at a peer receipt explicitly saved unread, skipping quiet receipts", () => {
    const receipt = {
      kind: "bot_message_received" as const,
      fromBotId: "bot-reviewer",
      fromBotName: "Reviewer",
      text: "The review is finished.",
    };
    const sent = {
      id: "sent",
      role: "bot",
      seq: 0,
      blocks: [
        {
          kind: "bot_message_sent" as const,
          toBotId: receipt.fromBotId,
          toBotName: receipt.fromBotName,
          text: "The draft has been filed.",
        },
      ],
    };
    const quiet = { id: "quiet", role: "user", seq: 1, blocks: [receipt] };
    const unread = {
      id: "unread",
      role: "user",
      seq: 2,
      replyToMessageId: sent.id,
      blocks: [{ ...receipt, markUnread: true as const }],
    };
    const transcript = foldPeerReplies([sent, quiet, unread], { includePeerReceipts: true });
    const exchanges = peerExchangeLines(transcript);
    const shown = transcript.messages.filter((message) => exchanges.lines.has(message.id));
    expect(unreadDividerMessageId(shown, 0, null)).toBe("unread");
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

  it("marks a saved unread update after quiet traffic pushed the read position off the page", () => {
    const receipt = {
      kind: "bot_message_received" as const,
      fromBotId: "bot-reviewer",
      fromBotName: "Reviewer",
      text: "The review is finished.",
    };
    const latestPage = [
      {
        id: "quiet",
        role: "bot",
        seq: 80,
        blocks: [
          {
            kind: "bot_message_sent" as const,
            toBotId: receipt.fromBotId,
            toBotName: receipt.fromBotName,
            text: "Please keep the report.",
          },
        ],
      },
      { id: "unread", role: "user", seq: 81, blocks: [{ ...receipt, markUnread: true as const }] },
    ];

    expect(unreadDividerMessageId(latestPage, 1, 80)).toBe("unread");
  });

  it("places the divider above an unread bot reply ahead of the saved unread update", () => {
    const latestPage = [
      {
        id: "reply",
        role: "bot",
        seq: 80,
        blocks: [{ kind: "text" as const, text: "I filed it." }],
      },
      {
        id: "unread",
        role: "user",
        seq: 81,
        blocks: [
          {
            kind: "bot_message_received" as const,
            fromBotId: "bot-reviewer",
            fromBotName: "Reviewer",
            text: "The review is finished.",
            markUnread: true as const,
          },
        ],
      },
    ];

    expect(unreadDividerMessageId(latestPage, 1, 80)).toBe("reply");
  });

  it("doesn't wait when the loaded page starts with a hidden message right after the cursor", () => {
    // The page starts at seq 50, a hidden tool message; only the reply at 51 is visible.
    expect(unreadDividerMessageId([{ id: "m51", role: "bot", seq: 51 }], 49, 50)).toBe("m51");
  });

  it("follows the server's first unread over a peer reply whose marker sits on the read part of the page", () => {
    const receipt = {
      kind: "bot_message_received" as const,
      fromBotId: "bot-reviewer",
      fromBotName: "Reviewer",
      text: "Please check the draft.",
    };
    // Seq 1 is run-a's marker: read, and outside the page that starts at seq 3.
    const page = [
      {
        id: "msg_3",
        role: "bot",
        seq: 3,
        runId: "run-a",
        blocks: [{ kind: "text" as const, text: "Checked." }],
      },
      { id: "msg_4", role: "user", seq: 4, runId: "run-b", blocks: [receipt] },
      {
        id: "msg_5",
        role: "bot",
        seq: 5,
        runId: "run-b",
        blocks: [{ kind: "text" as const, text: "Done." }],
      },
      {
        id: "msg_6",
        role: "bot",
        seq: 6,
        blocks: [{ kind: "text" as const, text: "Your report is ready." }],
      },
    ];
    const { messages } = foldPeerReplies(page, {
      includePeerReceipts: true,
      knownPeerRunIds: ["run-a"],
    });
    expect(messages.map((message) => message.id)).toEqual(["msg_3", "msg_4", "msg_6"]);

    expect(unreadDividerMessageId(messages, 2, 3, "me", "msg_6")).toBe("msg_6");
    expect(
      resolveUnreadJumpPill({
        readBoundary: { visit: 1, seq: 2, firstUnreadMessageId: "msg_6" },
        visibleMessages: messages,
        olderCursor: 3,
        dividerVisibleInViewport: false,
        viewingJumpedWindow: false,
        dismissed: false,
        meId: "me",
      }),
    ).toEqual({ visible: true, mode: "in-page", targetMessageId: "msg_6" });
  });

  it("preserves 3-tier priority across string, null, and undefined firstUnreadMessageId with saved unread receipts", () => {
    const latestPage = [
      {
        id: "quiet",
        role: "bot",
        seq: 80,
        blocks: [
          {
            kind: "bot_message_sent" as const,
            toBotId: "bot-reviewer",
            toBotName: "Reviewer",
            text: "Sent",
          },
        ],
      },
      {
        id: "receipt-unread",
        role: "user",
        seq: 81,
        blocks: [
          {
            kind: "bot_message_received" as const,
            fromBotId: "bot-reviewer",
            fromBotName: "Reviewer",
            text: "Saved unread",
            markUnread: true as const,
          },
        ],
      },
    ];
    // Tier 2 (off-page server string): later receipt never steals divider; pill jumps cross-page.
    expect(unreadDividerMessageId(latestPage, 1, 80, "me", "m20")).toBeNull();
    expect(
      resolveUnreadJumpPill({
        readBoundary: { visit: 1, seq: 1, firstUnreadMessageId: "m20" },
        visibleMessages: latestPage,
        olderCursor: 80,
        dividerVisibleInViewport: false,
        viewingJumpedWindow: false,
        dismissed: false,
        meId: "me",
      }),
    ).toEqual({ visible: true, mode: "cross-page", targetMessageId: "m20" });

    // Tier 2 (in-page server string): targets that receipt in-page.
    expect(unreadDividerMessageId(latestPage, 1, 80, "me", "receipt-unread")).toBe(
      "receipt-unread",
    );
    expect(
      resolveUnreadJumpPill({
        readBoundary: { visit: 1, seq: 1, firstUnreadMessageId: "receipt-unread" },
        visibleMessages: latestPage,
        olderCursor: 80,
        dividerVisibleInViewport: false,
        viewingJumpedWindow: false,
        dismissed: false,
        meId: "me",
      }),
    ).toEqual({ visible: true, mode: "in-page", targetMessageId: "receipt-unread" });

    // Tier 2 (server confirmed null): both divider and pill are absent regardless of olderCursor.
    expect(unreadDividerMessageId(latestPage, 1, 80, "me", null)).toBeNull();
    expect(unreadDividerMessageId(latestPage, 1, null, "me", null)).toBeNull();
    expect(
      resolveUnreadJumpPill({
        readBoundary: { visit: 1, seq: 1, firstUnreadMessageId: null },
        visibleMessages: latestPage,
        olderCursor: 80,
        dividerVisibleInViewport: false,
        viewingJumpedWindow: false,
        dismissed: false,
        meId: "me",
      }),
    ).toEqual({ visible: false, mode: "in-page", targetMessageId: null });

    // Tier 3 (undefined / legacy / timed-out): preserves #8441 fallback and pill matches divider.
    expect(unreadDividerMessageId(latestPage, 1, 80, "me", undefined)).toBe("receipt-unread");
    expect(
      resolveUnreadJumpPill({
        readBoundary: { visit: 1, seq: 1 },
        visibleMessages: latestPage,
        olderCursor: 80,
        dividerVisibleInViewport: false,
        viewingJumpedWindow: false,
        dismissed: false,
        meId: "me",
      }),
    ).toEqual({ visible: true, mode: "in-page", targetMessageId: "receipt-unread" });
  });

  it("classifies visible rows, substantive unreads, hidden prefixes, and folded targets", () => {
    const step = { blocks: [{ kind: "steps" as const, steps: [{ label: "T", count: 1 }] }] };
    const dismissed = {
      kind: "choice" as const,
      question: "Q",
      options: [{ id: "a", letter: "A", label: "A" }],
      answerId: "_dismissed",
    };
    for (const blocks of [
      step.blocks,
      [{ kind: "progress" as const, text: "W", activity: true as const }],
      [{ kind: "import_setup" as const, items: [], undone: true as const }],
      [dismissed],
    ]) {
      expect(hasVisibleMessageContent({ blocks })).toBe(false);
    }
    expect(hasVisibleMessageContent(step, true)).toBe(true);
    const quote = {
      role: "user",
      author: { id: "me", name: "A" },
      blocks: [],
      replyQuotes: [{ messageId: "m0", quote: "Q" }],
    };
    const peer = {
      role: "bot",
      blocks: [{ kind: "bot_message_sent" as const, toBotId: "b2", toBotName: "P", text: "Hi" }],
    };
    const peerUnread = {
      role: "bot",
      blocks: [
        {
          kind: "bot_message_sent" as const,
          toBotId: "b2",
          toBotName: "P",
          text: "Hi",
          markUnread: true as const,
        },
      ],
    };
    const react = {
      role: "user",
      author: { id: "o", name: "B" },
      replyToMessageId: "m0",
      blocks: [{ kind: "text" as const, text: "👍" }],
    };
    expect([
      hasVisibleMessageContent(quote),
      isUnreadSubstantiveMessage(quote, "me"),
      isUnreadSubstantiveMessage(quote, "o"),
    ]).toEqual([true, false, true]);
    expect([
      isVisibleTranscriptMessage(peer),
      isUnreadSubstantiveMessage(peer, "me"),
      isUnreadSubstantiveMessage(peerUnread, "me"),
      isVisibleTranscriptMessage(react),
      isUnreadSubstantiveMessage(react, "me"),
    ]).toEqual([true, false, true, false, false]);
    expect(
      unreadDividerMessageId(
        [
          { id: "m0", role: "bot", seq: 0, ...step },
          { id: "m1", role: "bot", seq: 1, blocks: [{ kind: "text", text: "R" }] },
        ],
        0,
        null,
      ),
    ).toBeNull();
    const [a, b] = [new Map([["m1", "m2"]]), new Map([["m2", "m3"]])];
    expect(resolveFoldedMessageId("m1", a, b)).toBe("m3");
    expect(
      withResolvedFirstUnread({ visit: 1, seq: 0, firstUnreadMessageId: "m1" }, a, b)
        ?.firstUnreadMessageId,
    ).toBe("m3");
  });
});

describe("voiceChatHoldsMessage", () => {
  it("finds the first unread reply inside a voice card that starts with the user's turn", () => {
    const messages = [
      {
        id: "m1",
        role: "user",
        seq: 1,
        callId: "call-1",
        runId: "run-1",
        blocks: [{ kind: "text" as const, text: "Hello" }],
      },
      {
        id: "m2",
        role: "bot",
        seq: 2,
        runId: "run-1",
        blocks: [{ kind: "text" as const, text: "Hi" }],
      },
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
    const first = settleReadBoundary(null, 1, { visit: 1, seq: 3, firstUnreadMessageId: "m4" });
    expect(first).toEqual({ visit: 1, seq: 3, firstUnreadMessageId: "m4" });
    expect(settleReadBoundary(first, 1, { visit: 1, seq: null, firstUnreadMessageId: null })).toBe(
      first,
    );
  });

  it("drops a late answer from a chat the user has left", () => {
    // Open A (visit 1), switch to B (visit 2), B answers, then A's slow answer arrives.
    const b = settleReadBoundary(null, 2, { visit: 2, seq: 7 });
    expect(settleReadBoundary(b, 2, { visit: 1, seq: 3 })).toEqual({ visit: 2, seq: 7 });
    expect(settleReadBoundary(null, 2, { visit: 1, seq: 3 })).toBeNull();
  });

  it("keeps the earliest ordered answer when responses settle out of order and lets clear (order 0) win", () => {
    const req1: ReadBoundary = { visit: 1, seq: 100, firstUnreadMessageId: "m101", order: 1 };
    const req2: ReadBoundary = { visit: 1, seq: 120, order: 2 };
    const cleared: ReadBoundary = { visit: 1, seq: null, firstUnreadMessageId: null, order: 0 };

    // Out-of-order: req2 arrives first (e.g. after 10s queue release), then req1 replaces it.
    const afterReq2 = settleReadBoundary(null, 1, req2);
    expect(afterReq2).toEqual(req2);
    expect(settleReadBoundary(afterReq2, 1, req1)).toEqual(req1);
    expect(settleReadBoundary(req1, 1, req2)).toEqual(req1);

    // Explicit clear (order 0) blocks late req1 and req2 regardless of arrival order.
    const afterClear = settleReadBoundary(afterReq2, 1, cleared);
    expect(afterClear).toEqual(cleared);
    expect(settleReadBoundary(afterClear, 1, req1)).toEqual(cleared);
    expect(settleReadBoundary(afterClear, 1, req2)).toEqual(cleared);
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

describe("unread jump invariants U1-U7", () => {
  const kinds = "bot me other reaction delivery steps receipt".split(" ");
  const mk = (seq: number, k: string, target?: string) => {
    const b = { id: `m${seq}`, threadId: "t", seq, createdAt: "2026-01-01T00:00:00.000Z" };
    if (k === "me" || k === "other")
      return {
        ...b,
        role: "user" as const,
        author: { id: k === "me" ? "me" : "o", name: k },
        blocks: [{ kind: "text" as const, text: k }],
      };
    if (k === "reaction" && target)
      return {
        ...b,
        role: "user" as const,
        author: { id: "o", name: "o" },
        replyToMessageId: target,
        blocks: [{ kind: "text" as const, text: "👍" }],
      };
    if (k === "delivery")
      return { ...b, role: "user" as const, blocks: [{ kind: "delivery" as const }] };
    if (k === "steps")
      return {
        ...b,
        role: "bot" as const,
        blocks: [{ kind: "steps" as const, steps: [{ label: "T", count: 1 }] }],
      };
    if (k === "receipt")
      return {
        ...b,
        role: "bot" as const,
        blocks: [{ kind: "bot_message_sent" as const, toBotId: "b2", toBotName: "P", text: "Go" }],
      };
    return { ...b, role: "bot" as const, blocks: [{ kind: "text" as const, text: `b${seq}` }] };
  };
  type Msg = ReturnType<typeof mk>;

  it("U1/U2/U7: pill mode, suppression, hidden gaps, and legacy fallback match divider semantics", () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom(...kinds), { maxLength: 35 }),
        fc.option(fc.integer({ min: -1, max: 35 }), { nil: null }),
        fc.nat(35),
        fc.tuple(fc.boolean(), fc.boolean(), fc.boolean(), fc.boolean()),
        (ks, readSeq, splitAt, [inView, jumped, dismissed, legacy]) => {
          const msgs: Msg[] = [];
          let lastVis: string | undefined;
          for (const [i, k] of ks.entries()) {
            const m = mk(i, k, lastVis);
            msgs.push(m);
            if (k !== "reaction" && k !== "delivery" && k !== "steps") lastVis = m.id;
          }
          const srv = unreadDividerMessageId(msgs, readSeq, null, "me");
          const from = Math.min(splitAt, msgs.length);
          const loaded = msgs.slice(from);
          const oc = from > 0 ? from : null;
          const rb = { visit: 1, seq: readSeq, ...(legacy ? {} : { firstUnreadMessageId: srv }) };
          const pill = resolveUnreadJumpPill({
            readBoundary: rb,
            visibleMessages: loaded,
            olderCursor: oc,
            dividerVisibleInViewport: inView,
            viewingJumpedWindow: jumped,
            dismissed,
            meId: "me",
          });
          if (readSeq === null || dismissed || jumped || (!legacy && srv === null)) {
            expect(pill.visible).toBe(false);
            return;
          }
          const loc = unreadDividerMessageId(loaded, readSeq, oc, "me", legacy ? undefined : srv);
          if (loc !== null)
            expect(pill).toEqual({
              visible: !inView,
              mode: "in-page",
              targetMessageId: !inView ? loc : null,
            });
          else if (!legacy && srv !== null && oc !== null && oc > readSeq + 1)
            expect(pill).toEqual({ visible: true, mode: "cross-page", targetMessageId: srv });
          else expect(pill.visible).toBe(false);
        },
      ),
      { seed: 2026, numRuns: 250 },
    );
  });

  it("U3-U6: visit lifecycle, dismissal monotonicity, cross-page jump, and forward bridge", () => {
    const snap = (rows: Msg[]) => {
      const lo = Math.max(0, rows.length - 6);
      return {
        threadId: "t",
        cursor: rows.length,
        olderCursor: lo > 0 ? lo : null,
        run: null,
        messages: rows.slice(lo),
      };
    };
    type Snap = ReturnType<typeof snap>;
    const opsArb = fc.array(fc.constantFrom(..."open sse click bridge leave".split(" ")), {
      maxLength: 20,
    });
    fc.assert(
      fc.property(opsArb, (ops) => {
        const rows = [mk(0, "me"), ...Array.from({ length: 12 }, (_, i) => mk(i + 1, "bot"))];
        let visit = 1;
        let dis: number | null = null;
        let snapshot: Snap = snap(rows);
        let newerCursor: number | null = null;
        let rb: ReadBoundary | null = {
          visit: 1,
          seq: 1,
          firstUnreadMessageId: unreadDividerMessageId(rows, 1, null, "me"),
          order: 1,
        };
        const pillOf = (cached = false) =>
          cached
            ? { visible: false, mode: "in-page" as const, targetMessageId: null }
            : resolveUnreadJumpPill({
                readBoundary: rb?.visit === visit ? rb : null,
                visibleMessages: threadWindowMessages(snapshot.messages, newerCursor),
                olderCursor: snapshot.olderCursor,
                dividerVisibleInViewport: false,
                viewingJumpedWindow: newerCursor !== null,
                dismissed: dis === visit,
                meId: "me",
              });
        for (const op of ops) {
          if (op === "open") {
            visit += 1;
            newerCursor = null;
            snapshot = snap(rows);
            expect(pillOf(true).visible).toBe(false);
            rb = settleReadBoundary(rb, visit, {
              visit: visit - 1,
              seq: 0,
              firstUnreadMessageId: null,
              order: 1,
            });
            rb = settleReadBoundary(rb, visit, {
              visit,
              seq: 1,
              firstUnreadMessageId: unreadDividerMessageId(rows, 1, null, "me"),
              order: 1,
            });
            expect(rb?.visit).toBe(visit);
          } else if (op === "sse") {
            const m = mk(rows.length, "bot");
            rows.push(m);
            const reduced = reduceThreadSnapshot(snapshot, {
              type: "thread.message.created",
              seq: m.seq + 1,
              payload: { ...m, messageId: m.id },
            });
            expect(reduced).not.toBeNull();
            snapshot = reduced!;
            expect(snapshot.messages.at(-1)?.id).toBe(m.id);
            if (dis === visit) expect(pillOf().visible).toBe(false);
          } else if (op === "click") {
            const p = pillOf();
            if (!p.visible || !p.targetMessageId) continue;
            if (p.mode === "cross-page") {
              const i = rows.findIndex((r) => r.id === p.targetMessageId);
              const [lo, hi] = [Math.max(0, i - 2), Math.min(rows.length - 1, i + 2)];
              const opened = openThreadWindow(snapshot, {
                threadId: "t",
                olderCursor: lo > 0 ? lo : null,
                messages: rows.slice(lo, hi + 1),
              });
              snapshot = opened.snapshot;
              newerCursor = opened.newerCursor;
              expect(newerCursor).not.toBeNull();
            }
            dis = visit;
            expect(pillOf().visible).toBe(false);
          } else if (op === "bridge" && newerCursor !== null) {
            const probe: number = newerCursor + 1;
            const hi = Math.min(rows.length - 1, probe + 4);
            const bridged: { snapshot: Snap; newerCursor: number | null } = appendNewerThreadPage(
              snapshot,
              newerCursor,
              {
                threadId: "t",
                olderCursor: probe > 0 ? probe : null,
                messages: rows.slice(probe, hi + 1),
              },
              hi,
            );
            snapshot = bridged.snapshot;
            newerCursor = bridged.newerCursor;
            if (newerCursor === null) {
              expect(threadWindowMessages(snapshot.messages, newerCursor).at(-1)?.id).toBe(
                rows.at(-1)?.id,
              );
            }
          } else if (op === "leave" && newerCursor !== null) {
            snapshot = leaveThreadWindow(snapshot, newerCursor);
            newerCursor = null;
            expect(snapshot.messages.at(-1)?.id).toBe(rows.at(-1)?.id);
          }
        }
      }),
      { seed: 8062, numRuns: 100 },
    );
  });
});
