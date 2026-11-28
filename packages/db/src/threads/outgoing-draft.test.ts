import type { OutgoingDraft } from "@rakazo/contracts";
import { CATALOG_APPROVAL_TOOL, outgoingDraftAnswer } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { editOutgoingDraft } from "./outgoing-draft.js";

const draft: OutgoingDraft = {
  source: "Mail",
  keys: { to: "recipient", subject: "subject", body: "body" },
  values: { kind: "email", to: "first@example.test", subject: "Review", body: "First draft" },
};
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
    const other = { action: "label", arguments: { id: "thread-1" } };
    expect(
      editOutgoingDraft({ id: "effect", request: { tools: [other, item] } }, batchDraft, answer),
    ).toEqual({
      values,
      request: { tools: [other, { ...item, arguments: edited }] },
    });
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

  it("writes an edited BCC back in the shape the connector uses", () => {
    const people = {
      ...draft,
      keys: { ...draft.keys, bcc: "bcc" },
      bccList: "people" as const,
      values: { ...draft.values, bcc: "hidden@example.test" },
    };
    const request = {
      ...args,
      bcc: [{ email: "hidden@example.test", name: "Hidden" }],
    };
    const next = { ...values, bcc: "copy@example.test" };
    expect(
      editOutgoingDraft({ id: "effect", request }, people, outgoingDraftAnswer(next))?.request,
    ).toEqual({
      recipient: next.to,
      subject: next.subject,
      body: next.body,
      bcc: [{ email: "copy@example.test" }],
    });
    expect(
      editOutgoingDraft(
        { id: "effect", request },
        people,
        outgoingDraftAnswer({ ...next, bcc: "" }),
      )?.request,
    ).toEqual({ recipient: next.to, subject: next.subject, body: next.body });
  });

  it("edits the email inside a Nylas send and keeps the confirmation hash", () => {
    const message = {
      to: [{ email: draft.values.to }],
      subject: draft.values.subject,
      body: draft.values.body,
    };
    const card = {
      ...draft,
      keys: { to: "to", subject: "subject", body: "body", bcc: "bcc" },
      envelope: "message_request",
      toList: "people" as const,
      bccList: "people" as const,
      values: { ...draft.values, bcc: "" },
    };
    const request = { grant_id: "grant-1", confirmation_hash: "hash-1", message_request: message };
    expect(
      editOutgoingDraft({ id: "effect", request }, card, outgoingDraftAnswer(values))?.request,
    ).toEqual({
      grant_id: "grant-1",
      confirmation_hash: "hash-1",
      message_request: {
        to: [{ email: values.to }],
        subject: values.subject,
        body: values.body,
      },
    });
  });

  it("keeps a recipient name when that address was not edited", () => {
    const person = { email: draft.values.to, name: "Sam" };
    const card = {
      ...draft,
      keys: { to: "to", subject: "subject", body: "body" },
      toList: "people" as const,
    };
    const request = { to: [person], subject: draft.values.subject, body: draft.values.body };
    const next = { ...draft.values, body: "Edited text" };
    expect(
      editOutgoingDraft({ id: "effect", request }, card, outgoingDraftAnswer(next))?.request,
    ).toEqual({ ...request, body: next.body });
  });

  it("marks a wrapped send when the owner edits a confirmation-bound draft", () => {
    const card = { ...draft, refreshConfirmation: true };
    const request = [CATALOG_APPROVAL_TOOL, "mcp_execute_tool", { arguments: args }];
    expect(
      editOutgoingDraft({ id: "effect", request }, card, outgoingDraftAnswer(values))?.request,
    ).toEqual([CATALOG_APPROVAL_TOOL, "mcp_execute_tool", { arguments: edited, cardEdited: true }]);
    expect(
      editOutgoingDraft({ id: "effect", request }, card, outgoingDraftAnswer(draft.values))
        ?.request,
    ).toEqual(request);
  });

  it("leaves an omitted reply subject out until the owner writes one", () => {
    const card = {
      ...draft,
      keys: { to: "to", subject: "subject", body: "body" },
      values: { kind: "email" as const, to: "", subject: "", body: "Thanks", reply: true as const },
    };
    const request = { body: "Thanks" };
    expect(
      editOutgoingDraft({ id: "effect", request }, card, outgoingDraftAnswer(card.values))?.request,
    ).toEqual(request);
    expect(
      editOutgoingDraft(
        { id: "effect", request },
        card,
        outgoingDraftAnswer({ ...card.values, subject: "Hello" }),
      )?.request,
    ).toEqual({ ...request, subject: "Hello" });
  });

  it("rejects an address line with an empty entry", () => {
    expect(
      editOutgoingDraft(
        { id: "effect", request: args },
        draft,
        outgoingDraftAnswer({ ...values, to: "a@example.com,,b@example.com" }),
      ),
    ).toBeUndefined();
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
});
