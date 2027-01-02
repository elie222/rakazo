import type { OutgoingDraft } from "@rakazo/contracts";
import { CATALOG_APPROVAL_TOOL, outgoingDraftAnswer } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import {
  editOutgoingDraft,
  outgoingDraftAnswerWantsAlways,
  outgoingDraftEmailRecipients,
} from "./outgoing-draft.js";

const draft = {
  source: "Mail",
  keys: { to: "recipient", subject: "subject", body: "body" },
  values: { kind: "email", to: "first@example.test", subject: "Review", body: "First draft" },
} satisfies OutgoingDraft;
const args = { recipient: "first@example.test", subject: "Review", body: "First draft" };
const values = {
  kind: "email",
  to: "second@example.test",
  subject: "Revised",
  body: "Edited text",
} as const;
const edited = { recipient: values.to, subject: values.subject, body: values.body };
const route = { connectionId: "original-account", toolName: "send_email" };

describe("editOutgoingDraft", () => {
  it.each([
    { request: args, expected: edited },
    {
      request: [CATALOG_APPROVAL_TOOL, "direct", { route, args }],
      expected: [CATALOG_APPROVAL_TOOL, "direct", { route, args: edited }],
    },
    {
      request: [
        CATALOG_APPROVAL_TOOL,
        "app_execute_tool",
        { id: "original", arguments: args },
        route,
      ],
      expected: [
        CATALOG_APPROVAL_TOOL,
        "app_execute_tool",
        { id: "original", arguments: edited },
        route,
      ],
    },
  ])("changes the editable arguments and preserves the approved route", ({ request, expected }) => {
    expect(
      editOutgoingDraft({ id: "effect", request }, draft, outgoingDraftAnswer(values)),
    ).toEqual({
      values,
      request: expected,
    });
  });

  it("refuses another recipient when the tool always answers its own chat", () => {
    const reply = {
      source: "Telegram",
      keys: { to: "to", body: "message" },
      fixedRecipient: true,
      values: { kind: "message", to: "example-chat", body: "Yes" },
    } satisfies OutgoingDraft;
    const answered = (to: string) =>
      editOutgoingDraft(
        { id: "effect", request: { to: "example-chat", message: "Yes" } },
        reply,
        outgoingDraftAnswer({ kind: "message", to, body: "Yes, 3pm" }),
      )?.request;
    expect(answered("example-chat")).toEqual({ to: "example-chat", message: "Yes, 3pm" });
    expect(answered("other-chat")).toBeUndefined();
  });

  it("edits a single action and refuses a batch with a different operation or more actions", () => {
    const batch = { items: "tools", action: "action", arguments: "arguments", operation: "send" };
    const item = { action: "send", arguments: args };
    const answer = outgoingDraftAnswer(values);
    const batchDraft = { ...draft, batch };
    expect(
      editOutgoingDraft({ id: "effect", request: { tools: [item] } }, batchDraft, answer),
    ).toEqual({
      values,
      request: { tools: [{ ...item, arguments: edited }] },
    });
    expect(
      editOutgoingDraft({ id: "effect", request: { tools: [item, item] } }, batchDraft, answer),
    ).toBeUndefined();
    expect(
      editOutgoingDraft(
        { id: "effect", request: { tools: [{ ...item, action: "another" }] } },
        batchDraft,
        answer,
      ),
    ).toBeUndefined();
  });

  it("keeps an omitted email body absent unless the owner writes one", () => {
    const original = { to: draft.values.to, subject: "Review" };
    const subjectOnly = {
      ...draft,
      keys: { ...draft.keys, to: "to" },
      values: { ...values, to: original.to, body: "" },
    };
    const effect = { id: "effect", request: { ...original, subject: values.subject } };
    expect(
      editOutgoingDraft(effect, subjectOnly, outgoingDraftAnswer(subjectOnly.values))?.request,
    ).toEqual(effect.request);
    expect(editOutgoingDraft(effect, subjectOnly, outgoingDraftAnswer(values))?.request).toEqual({
      to: values.to,
      subject: values.subject,
      body: values.body,
    });
  });

  it("preserves single-element array recipients and reply metadata", () => {
    const arrayDraft = {
      source: "Gmail",
      keys: { to: "to", subject: "subject", body: "body" },
      values: {
        kind: "email",
        to: "first@example.test",
        subject: "Re: Intro",
        body: "First draft",
      },
    } satisfies OutgoingDraft;
    const effect = {
      id: "effect",
      request: {
        to: ["first@example.test"],
        subject: "Re: Intro",
        body: "First draft",
        replyThreadId: "thread-1",
      },
    };
    expect(editOutgoingDraft(effect, arrayDraft, outgoingDraftAnswer(values))?.request).toEqual({
      to: [values.to],
      subject: values.subject,
      body: values.body,
      replyThreadId: "thread-1",
    });
  });

  it("can edit a conversation from a channel ID to a named channel", () => {
    const message = { kind: "message", to: "C12345", body: "Note" } as const;
    const update = { ...message, to: "#general" };
    const card = { source: "Team chat", keys: { to: "channel", body: "text" }, values: message };
    const effect = { id: "effect", request: { channel: message.to, text: message.body } };
    expect(editOutgoingDraft(effect, card, outgoingDraftAnswer(update))?.request).toEqual({
      channel: "#general",
      text: message.body,
    });
  });

  it("edits a post's words but never which post it answers", () => {
    const reply = { kind: "post", replyTo: "190", body: "Thanks" } as const;
    const card = {
      source: "X",
      keys: { body: "text", replyTo: "reply_to" },
      values: reply,
    };
    const effect = { id: "effect", request: { text: "Thanks", reply_to: "190" } };
    expect(
      editOutgoingDraft(effect, card, outgoingDraftAnswer({ ...reply, body: "Thank you" })),
    ).toEqual({
      values: { ...reply, body: "Thank you" },
      request: { text: "Thank you", reply_to: "190" },
    });
    expect(
      editOutgoingDraft(effect, card, outgoingDraftAnswer({ ...reply, replyTo: "191" })),
    ).toEqual({ values: reply, request: { text: "Thanks", reply_to: "190" } });
    const fresh = {
      source: "X",
      keys: { body: "text" },
      values: { kind: "post", body: "Hi" },
    } as const;
    expect(
      editOutgoingDraft(
        { id: "effect", request: { text: "Hi" } },
        fresh,
        outgoingDraftAnswer({ ...fresh.values, replyTo: "190" }),
      ),
    ).toEqual({ values: fresh.values, request: { text: "Hi" } });
  });

  it("rejects an unreviewed request, invalid destination or extra arguments", () => {
    const effect = { id: "effect", request: args };
    expect(editOutgoingDraft(effect, draft, "allow")).toBeUndefined();
    expect(
      editOutgoingDraft(effect, draft, outgoingDraftAnswer({ ...values, subject: "", body: "" })),
    ).toBeUndefined();
    expect(
      editOutgoingDraft(effect, draft, outgoingDraftAnswer({ ...values, to: "invalid" })),
    ).toBeUndefined();
    expect(
      editOutgoingDraft(
        effect,
        draft,
        JSON.stringify({ outgoingDraft: { ...values, bcc: ["hidden@example.test"] } }),
      ),
    ).toBeUndefined();
    expect(
      editOutgoingDraft({ ...effect, request: edited }, draft, outgoingDraftAnswer(values)),
    ).toBeUndefined();
  });

  it("edits multiple to addresses, cc, bcc, and omitted subjects while enforcing singleRecipient", () => {
    const multiDraft = {
      source: "Email",
      keys: { to: "to", cc: "cc", bcc: "bcc", subject: "subject", body: "text" },
      values: {
        kind: "email",
        to: "a@example.test, b@example.test",
        cc: "c@example.test",
        subject: "Re: Intro",
        body: "First draft",
      },
    } satisfies OutgoingDraft;
    const effect = {
      id: "effect",
      request: {
        to: ["a@example.test", "b@example.test"],
        cc: ["c@example.test"],
        text: "First draft",
        inReplyTo: "msg-1",
      },
    };
    // Clearing cc removes it, leaving omitted subject omitted when unchanged.
    const cleared = {
      kind: "email" as const,
      to: "a@example.test, d@example.test",
      cc: "",
      subject: "Re: Intro",
      body: "Updated draft",
    };
    expect(editOutgoingDraft(effect, multiDraft, outgoingDraftAnswer(cleared))).toEqual({
      values: {
        kind: "email",
        to: "a@example.test, d@example.test",
        subject: "Re: Intro",
        body: "Updated draft",
      },
      request: {
        to: ["a@example.test", "d@example.test"],
        cc: [],
        text: "Updated draft",
        inReplyTo: "msg-1",
      },
    });
    // Editing an omitted subject writes the new subject onto the request.
    const editedSubject = { ...cleared, cc: "e@example.test", subject: "New subject" };
    expect(
      editOutgoingDraft(effect, multiDraft, outgoingDraftAnswer(editedSubject))?.request,
    ).toEqual({
      to: ["a@example.test", "d@example.test"],
      cc: ["e@example.test"],
      subject: "New subject",
      text: "Updated draft",
      inReplyTo: "msg-1",
    });
    expect(outgoingDraftEmailRecipients(editedSubject)).toEqual([
      "a@example.test",
      "d@example.test",
      "e@example.test",
    ]);
    expect(
      outgoingDraftAnswerWantsAlways(outgoingDraftAnswer(editedSubject, { always: true })),
    ).toBe(true);
    expect(outgoingDraftAnswerWantsAlways(outgoingDraftAnswer(editedSubject))).toBe(false);

    // A single-recipient tool rejects multiple To addresses; a draft without cc key rejects cc.
    const single = { ...draft, singleRecipient: true as const };
    expect(
      editOutgoingDraft(
        { id: "effect", request: args },
        single,
        outgoingDraftAnswer({ ...values, to: "a@example.test, b@example.test" }),
      ),
    ).toBeUndefined();
    expect(
      editOutgoingDraft(
        { id: "effect", request: args },
        draft,
        outgoingDraftAnswer({ ...values, cc: "c@example.test" }),
      ),
    ).toBeUndefined();

    // Clearing a string cc removes the optional field instead of writing an empty string.
    const stringCcEffect = {
      id: "effect",
      request: { to: "a@example.test", cc: "c@example.test", subject: "Hi", text: "Hello" },
    };
    const stringCcDraft = {
      source: "Email",
      keys: { to: "to", cc: "cc", subject: "subject", body: "text" },
      limits: { requireBody: true as const, maxSubjectLength: 500, maxRecipients: 10 },
      values: {
        kind: "email" as const,
        to: "a@example.test",
        cc: "c@example.test",
        subject: "Hi",
        body: "Hello",
      },
    } satisfies OutgoingDraft;
    expect(
      editOutgoingDraft(
        stringCcEffect,
        stringCcDraft,
        outgoingDraftAnswer({ ...stringCcDraft.values, cc: "" }),
      )?.request,
    ).toEqual({ to: "a@example.test", subject: "Hi", text: "Hello" });

    // Sender limits reject empty bodies, overly long subjects, and too many recipients.
    expect(
      editOutgoingDraft(
        stringCcEffect,
        stringCcDraft,
        outgoingDraftAnswer({ ...stringCcDraft.values, body: "   " }),
      ),
    ).toBeUndefined();
    expect(
      editOutgoingDraft(
        stringCcEffect,
        stringCcDraft,
        outgoingDraftAnswer({ ...stringCcDraft.values, subject: "s".repeat(501) }),
      ),
    ).toBeUndefined();
    expect(
      editOutgoingDraft(
        stringCcEffect,
        stringCcDraft,
        outgoingDraftAnswer({
          ...stringCcDraft.values,
          to: Array.from({ length: 10 }, (_, i) => `u${i}@example.test`).join(", "),
          cc: "extra@example.test",
        }),
      ),
    ).toBeUndefined();
  });
});
