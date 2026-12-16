// @vitest-environment jsdom
import { expect, it } from "vitest";
import {
  DELETED,
  G1,
  G2,
  header,
  message,
  renderTranscript,
} from "./group-transcript.test-support";

const ARCHIVED = "bot-archived";

function replyLine(messageId: string): string {
  return (
    document
      .querySelector(`[data-message-id="${messageId}"] [data-testid="reply-parent-preview"]`)
      ?.textContent?.replace(/\s+/g, " ")
      .trim() ?? ""
  );
}

it("group-removed-member-keeps-author-label", () => {
  renderTranscript(
    [
      message("g1", G1, [{ kind: "text", text: "Hello" }]),
      message("hand", G1, [{ kind: "handoff", fromBotId: G1, toBotId: G2, text: "Your turn" }]),
      message("g2", G2, [{ kind: "text", text: "Au" }]),
      message("gone", DELETED, [{ kind: "text", text: "Gone" }]),
      message("reply", G1, [{ kind: "text", text: "Seen" }], {
        replyToMessageId: "gone",
        replyPreview: { role: "bot", botId: DELETED, text: "Gone" },
      }),
      message("plain", undefined, [{ kind: "text", text: "Notice" }]),
    ],
    {
      members: [{ botId: G1, name: "G1" }],
      bots: [
        { id: G1, name: "G1" },
        { id: G2, name: "G2" },
      ],
      archivedBots: [],
    },
  );

  expect({
    g1: header("g1"),
    g2: header("g2"),
    gone: header("gone"),
    reply: replyLine("reply"),
    plain: header("plain"),
  }).toEqual({
    g1: "G1",
    g2: "G2",
    gone: "Deleted bot",
    reply: expect.stringContaining("Deleted bot: Gone"),
    plain: null,
  });
  expect(document.querySelector(`[data-message-id="plain"]`)?.textContent).not.toContain(
    "Deleted bot",
  );
});

it("group-removed-member-keeps-author-label for an archived bot", () => {
  renderTranscript(
    [
      message("old", ARCHIVED, [{ kind: "text", text: "Note" }]),
      message("reply", G1, [{ kind: "text", text: "Got it" }], {
        replyToMessageId: "old",
        replyPreview: { role: "bot", botId: ARCHIVED, text: "Note" },
      }),
    ],
    {
      members: [{ botId: G1, name: "G1" }],
      bots: [{ id: G1, name: "G1" }],
      archivedBots: [{ id: ARCHIVED, name: "G4" }],
    },
  );

  expect({ header: header("old"), reply: replyLine("reply") }).toEqual({
    header: "G4",
    reply: expect.stringContaining("G4: Note"),
  });
});

it("group-removed-member-keeps-author-label stays off a direct chat", () => {
  renderTranscript([message("direct", G1, [{ kind: "text", text: "Hello" }])], {
    members: undefined,
    bots: [{ id: G1, name: "Atlas" }],
    archivedBots: [{ id: G1, name: "Atlas" }],
  });

  expect(header("direct")).toBeNull();
  expect(document.querySelector(`[data-message-id="direct"]`)?.textContent).toContain("Hello");
  expect(document.querySelector(`[data-message-id="direct"]`)?.textContent).not.toContain("Atlas");
  expect(document.querySelector(`[data-message-id="direct"]`)?.textContent).not.toContain(
    "Deleted bot",
  );
});

it("group-removed-member-keeps-author-label prefers the current member", () => {
  renderTranscript([message("g1", G1, [{ kind: "text", text: "Hello" }])], {
    members: [{ botId: G1, name: "G1" }],
    bots: [{ id: G1, name: "Stale G1" }],
    archivedBots: [{ id: G1, name: "Older G1" }],
  });

  expect(header("g1")).toBe("G1");
  expect(document.querySelector(`[data-message-id="g1"]`)?.textContent).not.toContain("Stale");
  expect(document.querySelector(`[data-message-id="g1"]`)?.textContent).not.toContain("Older");
});

it("labels each consecutive sender once and starts over after a time separator", () => {
  const text = [{ kind: "text", text: "A message" }] as const;
  const member = { id: "member", name: "A member" };
  renderTranscript(
    [
      message("first", G1, [...text]),
      message("follow-up", G1, [...text]),
      message("other-bot", G2, [...text]),
      message("back", G1, [...text]),
      message("later", G1, [...text], { createdAt: "2026-11-12T12:00:00.000Z" }),
      message("member", undefined, [...text], { role: "user", author: member }),
      message("member-follow-up", undefined, [...text], { role: "user", author: member }),
    ],
    {
      members: [
        { botId: G1, name: "G1" },
        { botId: G2, name: "G2" },
      ],
      bots: [],
      archivedBots: [],
    },
  );

  expect(
    ["first", "follow-up", "other-bot", "back", "later", "member", "member-follow-up"].map(header),
  ).toEqual(["G1", null, "G2", "G1", "G1", "A member", null]);
});
