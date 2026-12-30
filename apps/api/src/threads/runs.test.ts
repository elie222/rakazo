import { meetingTranscriptMessage } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import { activityAlertsEnabled, activityPreview } from "./runs.js";

describe("run activity copy", () => {
  it.each([
    [
      "request",
      "Maya",
      "Please check the release workflow.",
      "Maya asked: Please check the release workflow.",
      "request",
    ],
    ["result", "Maya", "Ready", "Update from Maya: Ready", "update"],
    ["status", "Maya", "Ready", "Update from Maya: Ready", "update"],
    ["fyi", "Maya", "Ready", "Update from Maya: Ready", "update"],
    ["request", "  ", " first\n second ", "Another agent asked: first second", "request"],
    ["result", "  ", " first\n second ", "Update from Another agent: first second", "update"],
    ["request", " Maya ", " \n ", "Maya asked", "request"],
    ["result", " Maya ", "", "Update from Maya", "update"],
    ["request", "", "", "Another agent asked", "request"],
    ["result", "", "", "Update from Another agent", "update"],
  ])(
    "preserves the legacy label for %s from '%s' with text '%s'",
    (intent, fromBotName, text, legacy, kind) => {
      expect(
        activityPreview({
          trigger: "bot_message",
          prompt: "[bot] private internal routing envelope",
          sourceBlocks: [
            { kind: "bot_message_received", fromBotId: "peer", fromBotName, text, intent },
          ],
        }),
      ).toEqual({
        promptSnippet: legacy,
        agentMessage: {
          fromBotName: fromBotName.trim(),
          kind,
          text: text.replace(/\s+/g, " ").trim(),
        },
      });
    },
  );

  it.each(["created", "call_end"])("shows no prompt for a %s run", (trigger) => {
    expect(
      activityPreview({ trigger, prompt: "You were just created. Call ask_user right away." }),
    ).toEqual({ promptSnippet: "", agentMessage: null });
  });

  it("shows the recorded words of a meeting transcript, not the note around them", () => {
    const prompt = meetingTranscriptMessage("R&D ships on Friday");
    expect(activityPreview({ trigger: "user", prompt }).promptSnippet).toBe("R&D ships on Friday");
  });

  it("caps the whole legacy label and the structured text independently", () => {
    expect(activityPreview({ trigger: "user", prompt: " hello\n world " })).toEqual({
      promptSnippet: "hello world",
      agentMessage: null,
    });
    const preview = activityPreview({
      trigger: "bot_message",
      prompt: "internal",
      sourceBlocks: [
        {
          kind: "bot_message_received",
          fromBotId: "peer",
          fromBotName: "Peer",
          intent: "request",
          text: "x".repeat(130),
        },
      ],
    });
    expect(preview).toEqual({
      promptSnippet: `Peer asked: ${"x".repeat(107)}…`,
      agentMessage: { fromBotName: "Peer", kind: "request", text: `${"x".repeat(119)}…` },
    });
    expect(activityPreview({ trigger: "user", prompt: "x".repeat(130) }).promptSnippet).toBe(
      `${"x".repeat(119)}…`,
    );
  });

  it("keeps surrogate pairs intact at the activity preview boundary", () => {
    const emoji = "\u{1f600}";
    const preview = (prompt: string) => activityPreview({ trigger: "user", prompt }).promptSnippet;
    expect(preview("a".repeat(118) + emoji)).toBe("a".repeat(118) + emoji);
    expect(preview("a".repeat(118) + emoji + "x")).toBe("a".repeat(118) + "\u2026");
    expect(preview("a".repeat(117) + emoji + "xx")).toBe("a".repeat(117) + emoji + "\u2026");
  });

  it("keeps structured agent message text intact at the same boundary", () => {
    const text = "a".repeat(118) + "\u{1f600}x";
    const preview = activityPreview({
      trigger: "bot_message",
      prompt: "internal",
      sourceBlocks: [
        {
          kind: "bot_message_received",
          fromBotId: "peer",
          fromBotName: "Peer",
          text,
          intent: "request",
        },
      ],
    });
    expect(preview.agentMessage).toEqual({
      fromBotName: "Peer",
      kind: "request",
      text: "a".repeat(118) + "\u2026",
    });
  });

  it("previews a peer bot's Markdown as one plain line", () => {
    expect(
      activityPreview({
        trigger: "bot_message",
        prompt: "internal",
        sourceBlocks: [
          {
            kind: "bot_message_received",
            fromBotId: "peer",
            fromBotName: "Peer",
            text: "**Done:** shipped `v1`.\n- Checked the build\n- Tagged the release",
            intent: "result",
          },
        ],
      }),
    ).toEqual({
      promptSnippet: "Update from Peer: Done: shipped v1. Checked the build Tagged the release",
      agentMessage: {
        fromBotName: "Peer",
        kind: "update",
        text: "Done: shipped v1. Checked the build Tagged the release",
      },
    });
  });

  it("keeps a person's own prompt as they wrote it", () => {
    expect(activityPreview({ trigger: "user", prompt: "**Bold** and `code`" }).promptSnippet).toBe(
      "**Bold** and `code`",
    );
  });

  it.each([
    undefined,
    null,
    [],
    [{ kind: "invalid" }],
    [{ kind: "text", text: "not a peer message" }],
  ])("fails closed when an agent message has no valid structured source: %j", (sourceBlocks) => {
    expect(
      activityPreview({
        trigger: "bot_message",
        prompt: "[bot] private internal routing envelope",
        sourceBlocks,
      }),
    ).toEqual({ promptSnippet: "Message from another agent", agentMessage: { kind: "unknown" } });
  });
});

describe("run activity notification preference", () => {
  const off = { notifyOnFinish: false, thread: null };
  const on = { notifyOnFinish: true, thread: null };
  const row = (input: {
    userId?: string;
    status?: string;
    groupId?: string | null;
    externalConversationId?: string | null;
    reads?: Array<{ muted: boolean | null }>;
    botReads?: Array<{ muted: boolean | null }>;
    bot?: {
      notifyOnFinish: boolean;
      thread: { reads: Array<{ muted: boolean | null }> } | null;
      conversationMode?: string;
      memberThreads?: Array<{ reads: Array<{ muted: boolean | null }> }>;
    };
    routine?: { notify: boolean } | null;
  }) => ({
    userId: input.userId ?? "user-1",
    status: input.status ?? "completed",
    thread: {
      groupId: input.groupId ?? null,
      externalConversationId: input.externalConversationId ?? null,
      reads: input.reads ?? [],
    },
    bot: input.bot
      ? { conversationMode: "shared", memberThreads: [], ...input.bot }
      : {
          notifyOnFinish: true,
          conversationMode: "shared",
          thread: { reads: input.botReads ?? [] },
          memberThreads: [],
        },
    routine: input.routine ?? null,
  });

  it("follows a bot's own switch until the viewer mutes or unmutes it", () => {
    expect(activityAlertsEnabled(row({ bot: off }), "user-1")).toBe(false);
    expect(activityAlertsEnabled(row({ bot: off, groupId: "group-1" }), "user-1")).toBe(true);
    expect(activityAlertsEnabled(row({ bot: off, reads: [{ muted: false }] }), "user-1")).toBe(
      true,
    );
    expect(activityAlertsEnabled(row({ reads: [{ muted: true }] }), "user-1")).toBe(false);
  });

  it("lets the viewer's own waiting or failed run through a muted chat", () => {
    for (const status of ["failed", "waiting_input", "waiting_takeover"])
      expect(activityAlertsEnabled(row({ status, reads: [{ muted: true }] }), "user-1")).toBe(true);
    // A bot silent by its own switch stays silent until the viewer chooses, as its push does.
    expect(activityAlertsEnabled(row({ status: "failed", bot: off }), "user-1")).toBe(false);
  });

  it("keeps another member's run quiet and a routine's opt-out in force", () => {
    expect(activityAlertsEnabled(row({ status: "failed", userId: "user-2" }), "user-1")).toBe(
      false,
    );
    expect(
      activityAlertsEnabled(
        row({ status: "failed", routine: { notify: false }, reads: [{ muted: true }] }),
        "user-1",
      ),
    ).toBe(false);
    // A completion is not a routine's failure, so its switch does not silence it.
    expect(
      activityAlertsEnabled(row({ status: "completed", routine: { notify: false } }), "user-1"),
    ).toBe(true);
    // Opted in, a routine's failure speaks even on a bot that is silent by default.
    expect(
      activityAlertsEnabled(
        row({ status: "failed", routine: { notify: true }, bot: off }),
        "user-1",
      ),
    ).toBe(true);
    // Its switch decides failures alone: a question still reaches the owner.
    expect(
      activityAlertsEnabled(row({ status: "waiting_input", routine: { notify: false } }), "user-1"),
    ).toBe(true);
  });

  it("inherits the bot chat's mute for a connected conversation only", () => {
    expect(
      activityAlertsEnabled(
        row({ externalConversationId: "conv-1", botReads: [{ muted: true }] }),
        "user-1",
      ),
    ).toBe(false);
    expect(
      activityAlertsEnabled(row({ groupId: "group-1", botReads: [{ muted: true }] }), "user-1"),
    ).toBe(true);
  });
});

it("hides opaque sender names in Activity previews", () => {
  expect(
    activityPreview({
      trigger: "bot_message",
      prompt: "internal",
      sourceBlocks: [
        {
          kind: "bot_message_received",
          fromBotId: "peer",
          fromBotName: "__TestTok1__",
          text: "Ready",
          intent: "result",
        },
      ],
    }),
  ).toEqual({
    promptSnippet: "Update from Another agent: Ready",
    agentMessage: { fromBotName: "", kind: "update", text: "Ready" },
  });
});
