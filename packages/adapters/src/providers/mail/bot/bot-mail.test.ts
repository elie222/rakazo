import { describe, expect, it } from "vitest";
import {
  botMailUsesThreadTag,
  effectiveThreadId,
  extractThreadTagFromAddress,
  groupRowsIntoThreadSummaries,
  makeOutboundMessageId,
  makeReplyToAddress,
  pickBestMatchingThread,
} from "./index.js";

describe("bot-mail threading helpers", () => {
  it("falls back to row id when threadId is null", () => {
    expect(effectiveThreadId({ id: "msg-1", threadId: null })).toBe("msg-1");
    expect(effectiveThreadId({ id: "msg-2", threadId: "thread-1" })).toBe("thread-1");
  });

  it("formats outbound Message-ID and plus-tagged Reply-To addresses", () => {
    expect(makeOutboundMessageId("row_123", "Bots.Test")).toBe("<row_123@bots.test>");
    expect(makeReplyToAddress("Scout", "thr_abc", "Bots.Test")).toBe("scout+t.thr_abc@bots.test");
    expect(makeReplyToAddress("Scout", "thr_abc", "Bots.Test", { includeThreadTag: false })).toBe(
      "scout@bots.test",
    );
  });

  it("toggles Reply-To thread tagging via BOT_MAIL_REPLY_TO_THREAD_TAG", () => {
    expect(botMailUsesThreadTag({})).toBe(true);
    expect(botMailUsesThreadTag({ BOT_MAIL_REPLY_TO_THREAD_TAG: "true" })).toBe(true);
    expect(botMailUsesThreadTag({ BOT_MAIL_REPLY_TO_THREAD_TAG: "false" })).toBe(false);
    expect(botMailUsesThreadTag({ BOT_MAIL_REPLY_TO_THREAD_TAG: " 0 " })).toBe(false);
  });

  it("omits plus-tag from Reply-To when local-part would exceed 64 octets", () => {
    const longName = "a".repeat(50);
    const threadId = "t".repeat(20);
    expect(makeReplyToAddress(longName, threadId, "bots.test")).toBe(`${longName}@bots.test`);
  });

  it("extracts thread tags from plus-tagged and space-decoded addresses", () => {
    expect(extractThreadTagFromAddress("scout+t.thr_abc@bots.test", "bots.test")).toBe("thr_abc");
    expect(extractThreadTagFromAddress("scout t.thr_abc@bots.test", "bots.test")).toBe("thr_abc");
    expect(extractThreadTagFromAddress("scout+other@bots.test", "bots.test")).toBeNull();
    expect(extractThreadTagFromAddress("scout+t.thr_abc@other.test", "bots.test")).toBeNull();
  });

  it("picks the most recent matching reference thread without merging unrelated threads", () => {
    const t1 = new Date("2026-01-01T10:00:00Z");
    const t2 = new Date("2026-01-01T10:05:00Z");
    expect(
      pickBestMatchingThread(
        [
          { id: "m1", threadId: "t-first", messageId: "<msg-1@example.test>", receivedAt: t1 },
          { id: "m2", threadId: "t-second", messageId: "<msg-2@example.test>", receivedAt: t2 },
        ],
        ["<msg-1@example.test>", "<msg-2@example.test>"],
      ),
    ).toBe("t-second");
  });
});

describe("groupRowsIntoThreadSummaries", () => {
  const baseRow = {
    botId: "bot-1",
    messageId: null,
    references: [],
    fromAddress: "alice@example.test",
    fromName: "Alice",
    to: ["scout@bots.test"],
    cc: [],
    subject: "Hello",
    text: "Body text",
    sent: false,
    verified: true,
    readAt: null as Date | null,
    archivedAt: null as Date | null,
    receivedAt: new Date("2026-01-01T10:00:00Z"),
    attachments: [],
    labels: [] as Array<{ labelId: string }>,
  };

  it("groups messages by effective threadId and filters by folder", () => {
    const rows = [
      { ...baseRow, id: "m1", threadId: "t1", receivedAt: new Date("2026-01-01T10:00:00Z") },
      {
        ...baseRow,
        id: "m2",
        threadId: "t1",
        sent: true,
        readAt: new Date("2026-01-01T10:01:00Z"),
        receivedAt: new Date("2026-01-01T10:01:00Z"),
        text: "Reply from bot",
      },
      {
        ...baseRow,
        id: "m3",
        threadId: null,
        archivedAt: new Date("2026-01-01T11:00:00Z"),
        readAt: new Date("2026-01-01T11:00:00Z"),
        receivedAt: new Date("2026-01-01T09:00:00Z"),
        subject: "Archived",
      },
      {
        ...baseRow,
        id: "m4",
        threadId: "t-sent-only",
        sent: true,
        readAt: new Date("2026-01-01T12:00:00Z"),
        archivedAt: null,
        receivedAt: new Date("2026-01-01T12:00:00Z"),
        subject: "Sent only",
      },
    ];

    const inbox = groupRowsIntoThreadSummaries(rows, { folder: "inbox" });
    expect(inbox).toHaveLength(1);
    expect(inbox[0]).toMatchObject({
      id: "t1",
      messageCount: 2,
      unread: true,
      hasSent: true,
      archived: false,
      lastMessageId: "m2",
    });

    const sent = groupRowsIntoThreadSummaries(rows, { folder: "sent" });
    expect(sent.map((t) => t.id)).toEqual(["t-sent-only", "t1"]);
    expect(sent[0]?.archived).toBe(false);

    const archived = groupRowsIntoThreadSummaries(rows, { folder: "archived" });
    expect(archived.map((t) => t.id)).toEqual(["m3"]);

    const unread = groupRowsIntoThreadSummaries(rows, { folder: "unread" });
    expect(unread.map((t) => t.id)).toEqual(["t1"]);
  });

  it("filters by labelId across inbox, sent, and archived threads", () => {
    const rows = [
      { ...baseRow, id: "m1", threadId: "t1", labels: [{ labelId: "lbl-1" }] },
      {
        ...baseRow,
        id: "m2",
        threadId: "t2",
        archivedAt: new Date("2026-01-01T11:00:00Z"),
        labels: [{ labelId: "lbl-1" }],
      },
      { ...baseRow, id: "m3", threadId: "t3", labels: [{ labelId: "lbl-2" }] },
    ];
    const filtered = groupRowsIntoThreadSummaries(rows, { folder: "inbox", labelId: "lbl-1" });
    expect(filtered.map((t) => t.id)).toEqual(["t1", "t2"]);
  });
});
