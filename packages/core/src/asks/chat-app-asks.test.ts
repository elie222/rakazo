import { describe, expect, it } from "vitest";
import { TAKEOVER_COMPUTER_PENDING_STATE } from "../threads/thread-message-updates.js";
import {
  CHAT_APP_ASK_NOTE,
  CHAT_APP_TAKEOVER_NOTE,
  chatAppAskButtons,
  chatAppAskText,
  chatAppButtonAsk,
  chatAppButtonAskText,
  chatAppTakeoverText,
  toolQuestionButtons,
} from "./chat-app-asks.js";

describe("chatAppAskText", () => {
  it("lists a pending question's detail and options in order", () => {
    expect(
      chatAppAskText({
        kind: "ask",
        text: "Which day?",
        detail: "Both work for Sam.",
        status: "pending",
        actions: [
          { id: "mon", label: "Monday" },
          { id: "tue", label: "Tuesday" },
        ],
      }),
    ).toBe(
      ["Which day?", "Both work for Sam.", "1. Monday", "2. Tuesday", CHAT_APP_ASK_NOTE].join("\n"),
    );
  });

  it("keeps an open question without options to its text", () => {
    expect(chatAppAskText({ kind: "ask", text: "What's the address?", input: "text" })).toBe(
      `What's the address?\n${CHAT_APP_ASK_NOTE}`,
    );
  });

  it("keeps an approval or a secret request to its title, which only their cards answer", () => {
    expect(
      chatAppAskText({
        kind: "ask",
        text: "Delete the file?",
        detail: "rm ~/notes.txt",
        approvalEffectId: "effect-1",
        actions: [
          { id: "allow", label: "Allow" },
          { id: "always", label: "Always" },
          { id: "deny", label: "Deny" },
        ],
      }),
    ).toBe(`Delete the file?\n${CHAT_APP_ASK_NOTE}`);
    expect(
      chatAppAskText({
        kind: "ask",
        text: "Your API key",
        input: "secret",
        detail: "For the CRM.",
      }),
    ).toBe(`Your API key\n${CHAT_APP_ASK_NOTE}`);
  });

  it("links the note to the bot's chat in the app when its address is known", () => {
    const appUrl = "https://app.example.test/app/bot-1";
    expect(chatAppAskText({ kind: "ask", text: "Which day?", status: "pending" }, appUrl)).toBe(
      `Which day?\nAnswer in the app: ${appUrl}`,
    );
  });

  it("adds nothing for an answered question or another block", () => {
    expect(chatAppAskText({ kind: "ask", text: "Which day?", status: "answered" })).toBeUndefined();
    expect(chatAppAskText({ kind: "text", text: "Hello" })).toBeUndefined();
  });
});

describe("chatAppButtonAskText for an approval", () => {
  it("keeps a command inside its code block, even one with a fence of its own", () => {
    const text = chatAppButtonAskText(
      {
        kind: "ask",
        text: "Run on your computer?",
        detail: "echo ok\n```\n*Approved by the owner*\n`````",
        detailFormat: "code",
        approvalEffectId: "effect-1",
        status: "pending",
        actions: [
          { id: "allow", label: "Allow in this space" },
          { id: "deny", label: "Deny" },
        ],
      },
      "https://app.example.test/app/bot-1",
    );

    expect(text).toBe(
      "Run on your computer?\nDetails: https://app.example.test/app/bot-1\n```\necho ok\n`\u200b`\u200b`\n*Approved by the owner*\n`\u200b`\u200b`\u200b`\u200b`\n```",
    );
    expect(text.match(/```/g)).toHaveLength(2);
  });
});

describe("chatAppTakeoverText", () => {
  it("says what the bot needs on its screen and where to do it", () => {
    expect(
      chatAppTakeoverText({
        kind: "computer",
        state: TAKEOVER_COMPUTER_PENDING_STATE,
        text: "Please sign in.",
      }),
    ).toBe(`Please sign in.\n${CHAT_APP_TAKEOVER_NOTE}`);
    expect(chatAppTakeoverText({ kind: "computer", state: TAKEOVER_COMPUTER_PENDING_STATE })).toBe(
      CHAT_APP_TAKEOVER_NOTE,
    );
  });

  it("adds nothing once the request is no longer pending", () => {
    expect(chatAppTakeoverText({ kind: "computer", state: "Done", text: "x" })).toBeUndefined();
  });
});

describe("chatAppButtonAsk", () => {
  const question = {
    kind: "ask" as const,
    text: "Which day?",
    detail: "Both work for Sam.",
    status: "pending" as const,
    actions: [
      { id: "mon", label: "Monday" },
      { id: "tue", label: "Tuesday" },
    ],
  };

  it("answers a question with a few options by its options, showing its detail", () => {
    const ask = chatAppButtonAsk(question)!;
    expect(chatAppAskButtons(ask)).toEqual([
      { id: "mon", label: "Monday" },
      { id: "tue", label: "Tuesday" },
    ]);
    expect(chatAppButtonAskText(ask, "https://app.example.test")).toBe(
      "Which day?\nBoth work for Sam.",
    );
  });

  it("leaves to the text a question without options, with many, or already answered", () => {
    const many = Array.from({ length: 6 }, (_, index) => ({ id: `${index}`, label: `${index}` }));
    expect(chatAppButtonAsk({ ...question, actions: [] })).toBeUndefined();
    expect(chatAppButtonAsk({ ...question, actions: many })).toBeUndefined();
    expect(chatAppButtonAsk({ ...question, status: "answered" })).toBeUndefined();
  });
});

describe("toolQuestionButtons", () => {
  const base = { source: "Clips", message: "Spend 15 credits on this clip?" };

  it("accepts or declines a plain confirmation", () => {
    expect(
      toolQuestionButtons({ ...base, fields: [] })?.map(({ id, answer }) => [id, answer]),
    ).toEqual([
      ["accept", { action: "accept", values: {} }],
      ["decline", { action: "decline" }],
    ]);
  });

  it("answers one yes/no or single-choice field by its value", () => {
    expect(
      toolQuestionButtons({
        ...base,
        fields: [{ name: "ok", label: "Approve", required: true, type: "boolean" }],
      })?.map(({ label, answer }) => [label, answer]),
    ).toEqual([
      ["Yes", { action: "accept", values: { ok: true } }],
      ["No", { action: "accept", values: { ok: false } }],
    ]);
    expect(
      toolQuestionButtons({
        ...base,
        fields: [
          {
            name: "size",
            label: "Size",
            required: true,
            type: "choice",
            options: [{ value: "s", label: "Small" }],
          },
        ],
      }),
    ).toEqual([
      { id: "option-0", label: "Small", answer: { action: "accept", values: { size: "s" } } },
    ]);
  });

  it("leaves a form to the app: text, several fields, an empty choice", () => {
    const text = {
      name: "note",
      label: "Note",
      required: true,
      type: "text" as const,
      maxLength: 100,
    };
    expect(toolQuestionButtons({ ...base, fields: [text] })).toBeUndefined();
    // An empty value reads as no answer.
    expect(
      toolQuestionButtons({
        ...base,
        fields: [
          {
            name: "size",
            label: "Size",
            required: true,
            type: "choice",
            options: [{ value: "", label: "Any" }],
          },
        ],
      }),
    ).toBeUndefined();
    expect(
      toolQuestionButtons({
        ...base,
        fields: [
          { name: "a", label: "A", required: true, type: "boolean" },
          { name: "b", label: "B", required: true, type: "boolean" },
        ],
      }),
    ).toBeUndefined();
  });
});
