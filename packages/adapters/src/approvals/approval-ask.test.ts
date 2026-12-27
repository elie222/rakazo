import { describe, expect, it } from "vitest";
import { composioOutgoingDraft } from "../providers/integration/composio/composio-batch.js";
import {
  approvalActionName,
  approvalDetailLength,
  buildApprovalAskBlock,
  readableToolName,
  truncate,
} from "./approval-ask.js";

describe("truncate", () => {
  it("does not leave half an emoji before the ellipsis", () => {
    const cut = truncate(`${"a".repeat(9)}😀tail`, 10);
    expect(cut).toBe(`${"a".repeat(9)}…`);
    expect(() => encodeURIComponent(cut)).not.toThrow();
  });
});

describe("buildApprovalAskBlock", () => {
  const scopedBatch = {
    items: "calls",
    action: "path",
    arguments: "input",
    acceptsSingle: true,
    approvalScope: {
      connectionId: "notes-1",
      connectionName: "Personal notes",
      resolve: async () => ({}),
    },
  };

  it("offers only one-time approval when a scoped batch's paths exceed the preview", () => {
    const calls = Array.from({ length: 16 }, (_, i) => ({
      path: `tools.notes.action${i}${"x".repeat(400)}`,
      input: {},
    }));
    const block = buildApprovalAskBlock("effect", "notes_call", { calls }, [], {
      batch: scopedBatch,
    });
    expect(block).toMatchObject({
      actions: [{ id: "allow" }, { id: "deny" }],
    });
  });

  it("offers a saved rule when only the scoped action's input is truncated", () => {
    const calls = { path: "tools.notes.writeNote", input: { body: "x".repeat(5_000) } };
    const block = buildApprovalAskBlock("effect", "notes_call", { calls }, [], {
      batch: scopedBatch,
    });
    expect(block).toMatchObject({
      detail: expect.stringMatching(/^Personal notes\ntools\.notes\.writeNote\n/),
      actions: [{ id: "allow" }, { id: "always" }, { id: "deny" }],
    });
  });

  it("binds the approval to its effect and redacts secrets", () => {
    const block = buildApprovalAskBlock(
      "effect-1",
      "gmail_send_email",
      { to: "person@example.test", body: "token-secret" },
      ["token-secret"],
    );

    expect(block).toMatchObject({
      kind: "ask",
      approvalEffectId: "effect-1",
      actions: [
        { id: "allow", label: "Allow once" },
        { id: "always", label: "Always allow this tool" },
        { id: "deny", label: "Deny" },
      ],
    });
    expect(JSON.stringify(block)).not.toContain("token-secret");
  });

  it("shows an editable draft only when the full outgoing message fits on the card", () => {
    const args = { channel: "#general", text: "Review the report" };
    const entry = { action: "send", arguments: args };
    const options = {
      allowOutgoingDraft: true,
      batch: {
        items: "tools",
        action: "action",
        arguments: "arguments",
        outgoingDrafts: {
          send: {
            kind: "message" as const,
            source: "Team chat",
            keys: { to: "channel", body: "text" },
          },
        },
      },
    };
    expect(buildApprovalAskBlock("effect", "batch", { tools: [entry] }, [], options)).toMatchObject(
      {
        outgoingDraft: { values: { kind: "message", to: "#general", body: "Review the report" } },
        actions: [
          { id: "allow", label: "Send" },
          { id: "deny", label: "Discard" },
        ],
      },
    );
    expect(
      buildApprovalAskBlock("effect", "batch", { tools: [entry, entry] }, [], options),
    ).not.toHaveProperty("outgoingDraft");
    expect(
      buildApprovalAskBlock("effect", "batch", { tools: [entry] }, ["the report"], options),
    ).not.toHaveProperty("outgoingDraft");
    const attachment = { ...entry, arguments: { ...args, attachment: "example-file" } };
    expect(
      buildApprovalAskBlock("effect", "batch", { tools: [attachment] }, [], options),
    ).not.toHaveProperty("outgoingDraft");
  });

  it("keeps the redacted checker warning on the draft card", () => {
    const block = buildApprovalAskBlock(
      "effect",
      "send_message",
      { channel: "C123", text: "Status update" },
      ["private-name"],
      {
        allowOutgoingDraft: true,
        reviewReason: "This posts to private-name",
        outgoingDraft: {
          kind: "message",
          source: "Team chat",
          keys: { to: "channel", body: "text" },
        },
      },
    );
    expect(block).toHaveProperty("outgoingDraft");
    expect(block).toHaveProperty("detail", expect.stringContaining("This posts to"));
    expect(block).toHaveProperty("detail", expect.not.stringContaining("private-name"));
  });

  it("offers editable draft for built-in send_email with new recipients and respects once-only policy", () => {
    const emailPreview = {
      blocked: ["copy@example.test"],
      to: ["owner@example.test"],
      cc: ["copy@example.test"],
      subject: "Report",
      text: "Done",
    };
    const args = {
      to: ["owner@example.test"],
      cc: ["copy@example.test"],
      subject: "Report",
      text: "Done",
    };
    const fallbackCard = (onceOnly: boolean) =>
      buildApprovalAskBlock("effect", "send_email", args, [], { emailPreview, onceOnly });
    expect(fallbackCard(false)).toMatchObject({
      emailRecipients: emailPreview.blocked,
      emailEnvelope: { to: emailPreview.to, cc: emailPreview.cc },
      actions: [
        { id: "allow" },
        { id: "always", label: "Allow recipients for this bot" },
        { id: "deny" },
      ],
    });
    expect(fallbackCard(true)).toMatchObject({ actions: [{ id: "allow" }, { id: "deny" }] });

    const draftCard = (onceOnly: boolean) =>
      buildApprovalAskBlock("effect", "send_email", args, [], {
        emailPreview,
        onceOnly,
        allowOutgoingDraft: true,
      });
    expect(draftCard(false)).toMatchObject({
      emailRecipients: emailPreview.blocked,
      outgoingDraft: {
        source: "Email",
        keys: { to: "to", cc: "cc", subject: "subject", body: "text" },
        values: {
          kind: "email",
          to: "owner@example.test",
          cc: "copy@example.test",
          subject: "Report",
          body: "Done",
        },
      },
      actions: [
        { id: "allow", label: "Send" },
        { id: "always", label: "Allow recipients for this bot" },
        { id: "deny", label: "Discard" },
      ],
    });
    expect(draftCard(true)).toMatchObject({
      outgoingDraft: expect.objectContaining({ source: "Email" }),
      actions: [
        { id: "allow", label: "Send" },
        { id: "deny", label: "Discard" },
      ],
    });
  });
  it("previews a subject-only email with the recipient alias", () => {
    const outgoingDraft = {
      kind: "email" as const,
      source: "Mail",
      keys: { to: "recipient_email", subject: "subject", body: "body" },
      recipientAlias: "to",
    };
    const args = { to: "sam@example.test", subject: "Review" };
    const options = { outgoingDraft, allowOutgoingDraft: true };
    expect(buildApprovalAskBlock("effect", "send_email", args, [], options)).toMatchObject({
      outgoingDraft: {
        keys: { to: "to" },
        values: { kind: "email", to: args.to, subject: args.subject, body: "" },
      },
    });
    expect(
      buildApprovalAskBlock(
        "effect",
        "send_email",
        { ...args, recipient_email: "other@example.test" },
        [],
        options,
      ),
    ).not.toHaveProperty("outgoingDraft");
  });

  it("previews array-recipient, cc, and omitted-subject Gmail MCP replies and falls back on hidden fields", () => {
    const outgoingDraft = {
      kind: "email" as const,
      source: "Gmail",
      keys: { to: "to", cc: "cc", bcc: "bcc", subject: "subject", body: "body" },
      defaults: { attachments: [] as const },
      preservedKeys: ["replyThreadId", "includeSignature"],
    };
    const options = { outgoingDraft, allowOutgoingDraft: true };
    expect(
      buildApprovalAskBlock(
        "effect",
        "mcp__gmail__send_message",
        {
          to: ["sam@example.test", "alex@example.test"],
          cc: ["copy@example.test"],
          subject: "Re: Intro",
          body: "Book here",
          bcc: [],
          attachments: [],
          replyThreadId: "thread-42",
          includeSignature: true,
        },
        [],
        options,
      ),
    ).toMatchObject({
      outgoingDraft: {
        source: "Gmail",
        keys: { to: "to", cc: "cc", bcc: "bcc", subject: "subject", body: "body" },
        values: {
          kind: "email",
          to: "sam@example.test, alex@example.test",
          cc: "copy@example.test",
          subject: "Re: Intro",
          body: "Book here",
        },
      },
    });
    // Omitted subject on a reply still produces an editable draft.
    expect(
      buildApprovalAskBlock(
        "effect",
        "mcp__gmail__send_message",
        { to: ["sam@example.test"], body: "Book here", replyThreadId: "thread-42" },
        [],
        options,
      ),
    ).toMatchObject({
      outgoingDraft: {
        values: {
          kind: "email",
          to: "sam@example.test",
          subject: "",
          body: "Book here",
        },
      },
    });
    // draftId or htmlBody stay on the full card so uneditable content isn't hidden.
    for (const extra of [
      { to: ["a@example.test"], subject: "Hi", body: "Hello", draftId: "draft-1" },
      { to: ["a@example.test"], subject: "Hi", body: "Hello", htmlBody: "<p>Hi</p>" },
    ]) {
      expect(
        buildApprovalAskBlock("effect", "mcp__gmail__send_message", extra, [], options),
      ).not.toHaveProperty("outgoingDraft");
    }
  });

  it.each([
    ["one recipient", { to: "sam@example.test", subject: "Hi" }],
    ["several recipients", { to: ["sam@example.test", "alex@example.test"], subject: "Hi" }],
    ["Cc", { to: ["sam@example.test"], cc: ["copy@example.test"], subject: "Hi" }],
    ["Bcc", { to: ["sam@example.test"], bcc: "blind@example.test", subject: "Hi" }],
    ["a reply without a subject", { to: ["sam@example.test"], replyThreadId: "thread-42" }],
  ])("keeps an email that sends a file on the full card: %s", (_, envelope) => {
    const path = "docs/letter.txt";
    const card = (files: string[]) =>
      buildApprovalAskBlock("effect", "mcp__mail__send_email", { ...envelope, body: path }, [], {
        outgoingDraft: {
          kind: "email",
          source: "Mail",
          keys: { to: "to", cc: "cc", bcc: "bcc", subject: "subject", body: "body" },
          preservedKeys: ["replyThreadId"],
        },
        allowOutgoingDraft: true,
        connectorCall: {
          tool: "mcp__mail__send_email",
          args: {},
          executionId: "call",
          fileArguments: files.map(() => "body"),
        },
        files: files.map((place) => ({
          ...{ path: place, place, field: "body", name: "letter.txt" },
          ...{ size: 5, hash: "h" },
        })),
      });
    expect(card([])).toHaveProperty("outgoingDraft");
    const full = card([path]);
    expect(full).not.toHaveProperty("outgoingDraft");
    expect(full).toMatchObject({ actions: [{ id: "allow" }, { id: "always" }, { id: "deny" }] });
    const { detail } = full as { detail: string };
    expect(detail).toContain(`File: ${path} (TXT, 5 B)`);
    for (const value of Object.values(envelope).flat()) expect(detail).toContain(value);
  });

  it("drafts a public post or reply with no recipient and keeps other post options on the full card", () => {
    const options = {
      outgoingDraft: composioOutgoingDraft("TWITTER_CREATION_OF_A_POST"),
      allowOutgoingDraft: true,
    };
    const post = (args: Record<string, unknown>) =>
      buildApprovalAskBlock("effect", "TWITTER_CREATION_OF_A_POST", args, [], options);
    expect(post({ text: "Launch day" })).toMatchObject({
      outgoingDraft: { keys: { body: "text" }, values: { kind: "post", body: "Launch day" } },
      actions: [
        { id: "allow", label: "Post" },
        { id: "deny", label: "Discard" },
      ],
    });
    expect(post({ text: "Launch day" })).not.toHaveProperty("outgoingDraft.keys.replyTo");
    expect(post({ text: "Launch day" })).not.toHaveProperty("outgoingDraft.replyLink");
    expect(post({ text: "Thanks", reply_in_reply_to_tweet_id: "190" })).toMatchObject({
      outgoingDraft: {
        values: { kind: "post", replyTo: "190", body: "Thanks" },
        replyLink: "https://x.com/i/web/status/190",
      },
    });
    expect(post({ text: "Thanks", reply_in_reply_to_tweet_id: "1?x=/../" })).toHaveProperty(
      "outgoingDraft.replyLink",
      "https://x.com/i/web/status/1%3Fx%3D%2F..%2F",
    );
    expect(post({ text: "Look", quote_tweet_id: "190" })).not.toHaveProperty("outgoingDraft");
    expect(post({ text: "Look", reply_in_reply_to_tweet_id: null })).not.toHaveProperty(
      "outgoingDraft",
    );
  });

  it("offers no Always allow on an approval that asks every time", () => {
    const block = buildApprovalAskBlock(
      "effect-1",
      "schedule_create",
      { name: "Check", prompt: "Summarize changes", watch: { kind: "command", command: "ls" } },
      [],
      { onceOnly: true },
    );

    expect(block).toMatchObject({
      kind: "ask",
      text: "Allow Schedule create?",
      actions: [
        { id: "allow", label: "Allow once" },
        { id: "deny", label: "Deny" },
      ],
    });
  });

  it("bounds model-controlled summaries and details", () => {
    const block = buildApprovalAskBlock(
      "effect-1",
      "destination.write",
      { title: "t".repeat(1_000), body: "b".repeat(10_000) },
      [],
    );

    expect(block.kind).toBe("ask");
    if (block.kind !== "ask") throw new Error("expected ask block");
    expect(block.text.length).toBeLessThanOrEqual(501);
    expect(block.detail?.length).toBeLessThanOrEqual(4_001);
  });

  it("includes an optional review reason as the first detail line", () => {
    const block = buildApprovalAskBlock(
      "effect-1",
      "gmail_send_email",
      { to: "person@example.test", subject: "Hi" },
      [],
      { reviewReason: "Sends email outside the draft-only task." },
    );

    expect(block.kind).toBe("ask");
    if (block.kind !== "ask") throw new Error("expected ask block");
    expect(block.detail?.startsWith("Sends email outside the draft-only task.")).toBe(true);
    expect(block.detail).toContain("To: person@example.test");
  });

  it("uses a one-time create or cancel choice for a new security boundary", () => {
    const block = buildApprovalAskBlock(
      "effect-1",
      "create_space",
      { name: "Customer support" },
      [],
    );

    expect(block).toMatchObject({
      kind: "ask",
      text: "Create space “Customer support”?",
      actions: [
        { id: "allow", label: "Create space", outcome: "created" },
        { id: "deny", label: "Cancel", outcome: "cancelled" },
      ],
    });
    if (block.kind !== "ask") throw new Error("expected ask block");
    expect(block.detail).toContain("stay separate from other spaces");
  });
});

it("shows the instruction change as a line diff with Apply and Dismiss", () => {
  const block = buildApprovalAskBlock(
    "effect-1",
    "update_bot",
    {
      botId: "bot-1",
      previousInstructions: "Draft only",
      previousInstructionsFromBaseline: true,
      instructions: "Draft only\nAsk before sending",
      reason: "Learned preference",
    },
    [],
  );
  expect(block).toMatchObject({
    kind: "ask",
    detail: "  Draft only\n+ Ask before sending",
    instructionUpdate: {
      botId: "bot-1",
      before: "Draft only",
      after: "Draft only\nAsk before sending",
    },
    actions: [
      { id: "allow", label: "Apply" },
      { id: "deny", label: "Dismiss" },
    ],
  });
  // The stored provenance marker is not card copy.
  expect(JSON.stringify(block)).not.toContain("previousInstructionsFromBaseline");
});

it("redacts known secrets in instruction approval details and editable metadata", () => {
  const block = buildApprovalAskBlock(
    "effect-1",
    "update_bot",
    {
      botId: "bot-1",
      previousInstructions: "old fake-token",
      instructions: "new fake-token",
      reason: "reason fake-token",
    },
    ["fake-token"],
  );
  expect(JSON.stringify(block)).not.toContain("fake-token");
});

describe("bot management approval cards", () => {
  it.each([
    "create_group",
    "update_group",
    "set_child_instructions",
    "set_child_bot_model",
    "create_child_routine",
  ])("builds the %s card from the resolved summary", (toolName) => {
    const block = buildApprovalAskBlock(
      "effect-1",
      toolName,
      { name: "model typed this" },
      ["fake-token"],
      {
        summary: {
          title: "Create group “Launch”?",
          lines: ["Members: Scout, Writer", "Prompt: use fake-token"],
        },
      },
    );
    expect(block).toEqual({
      kind: "ask",
      approvalEffectId: "effect-1",
      text: "Create group “Launch”?",
      detail: "Members: Scout, Writer\nPrompt: use [redacted]",
      detailFormat: toolName === "set_child_instructions" ? "code" : "text",
      status: "pending",
      actions: [
        { id: "allow", label: "Allow once" },
        { id: "always", label: "Always allow this tool" },
        { id: "deny", label: "Deny" },
      ],
    });
  });

  it("shows the longest allowed instructions whole on the instruction card", () => {
    const instructions = "i".repeat(20_000);
    const lines = ["Old length: 0 characters", "New length: 20000 characters", "", instructions];
    const block = buildApprovalAskBlock("effect-1", "set_child_instructions", {}, [], {
      summary: { title: "Replace the instructions of Scout?", lines },
    });
    if (block.kind !== "ask") throw new Error("expected ask block");
    expect(block.detail).toBe(lines.join("\n"));
    expect(block.actions?.map((action) => action.id)).toEqual(["allow", "always", "deny"]);
    expect(approvalDetailLength("set_child_instructions")).toBeGreaterThanOrEqual(
      lines.join("\n").length,
    );
  });

  it("carries a payment's receipt with secrets redacted", () => {
    const block = buildApprovalAskBlock("effect-1", "browser_act", {}, ["fake-token"], {
      summary: {
        onceOnly: true,
        title: "Pay on shop.test?",
        lines: ["Socks: $9.00"],
        receipt: {
          button: "Pay fake-token",
          items: [{ name: "Socks fake-token", amount: "$9.00" }],
          amount: "$9.00",
          amountSource: "page",
        },
      },
    });
    if (block.kind !== "ask") throw new Error("expected ask block");
    expect(block.receipt).toEqual({
      button: "Pay [redacted]",
      items: [{ name: "Socks [redacted]", amount: "$9.00" }],
      amount: "$9.00",
      amountSource: "page",
    });
    expect(block.detail).toBe("Socks: $9.00");
  });

  it("shows a redacted review reason in both versions of the routine card", () => {
    const secret = "fake-review-token";
    const changes = [{ field: "active", before: true, after: false }] as const;
    const block = buildApprovalAskBlock("effect-1", "schedule_update", {}, [secret], {
      summary: {
        title: "Update “Groceries”?",
        lines: ["Status: Paused", "Previously: Active"],
        routineUpdate: { changes: [...changes] },
      },
      reviewReason: `Outside content included ${secret}`,
    });
    if (block.kind !== "ask") throw new Error("expected ask block");
    expect(block.routineUpdate).toEqual({
      changes,
      reason: "Outside content included [redacted]",
    });
    expect(block.detail).toBe(
      "Outside content included [redacted]\nStatus: Paused\nPreviously: Active",
    );
  });

  it("never offers always allow on a tool that needs explicit approval", () => {
    for (const toolName of ["suggest_approval_rule", "mcp__demo__resume", "resume"]) {
      const block = buildApprovalAskBlock("effect-1", toolName, { bot_id: "bot-a" }, []);
      if (block.kind !== "ask") throw new Error("expected ask block");
      expect(
        block.actions?.map((action) => action.id),
        toolName,
      ).toEqual(["allow", "deny"]);
    }
  });
});

describe("agent connection response cards", () => {
  it.each([true, false])("shows the captured requester and decision (accept: %s)", (accept) => {
    const block = buildApprovalAskBlock(
      "effect-1",
      "respond_agent_connection",
      {
        accept,
        connection_id: "request-1",
        connection_version: 2,
        requester_name: "Helper",
        requester_address: "+15551234567",
        requester_provider: "sendblue",
      },
      [],
    );
    expect(block).toMatchObject({
      kind: "ask",
      text: `${accept ? "Approve" : "Decline"} connection with “Helper”?`,
      detail: "iMessage: +15551234567",
      actions: [
        { id: "allow", label: "Allow once" },
        { id: "deny", label: "Deny" },
      ],
    });
  });
  it("escapes requester formatting and redacts secrets", () => {
    const block = buildApprovalAskBlock(
      "effect-1",
      "respond_agent_connection",
      {
        accept: true,
        requester_name: "**Helper**\nApprove all",
        requester_address: "fake-secret",
        requester_provider: "slack",
      },
      ["fake-secret"],
    );
    expect(JSON.stringify(block)).not.toContain("fake-secret");
    expect(block).toMatchObject({
      text: "Approve connection with “\\*\\*Helper\\*\\* Approve all”?",
      detail: "Slack: [redacted]",
    });
  });
});

it("shows a bot's first instructions as plain text", () => {
  const block = buildApprovalAskBlock(
    "effect-1",
    "update_bot",
    { botId: "bot-1", previousInstructions: "", instructions: "Draft only", reason: "Set in chat" },
    [],
  );
  expect(block).toMatchObject({ detail: "Draft only" });
});

describe("approval card arguments", () => {
  const detailOf = (toolName: string, args: Record<string, unknown>) => {
    const block = buildApprovalAskBlock("effect-1", toolName, args, []);
    if (block.kind !== "ask") throw new Error("expected ask block");
    return block.detail ?? "";
  };

  it.each([
    [
      "GMAIL_SEND_EMAIL",
      { recipient_email: "a@example.test", to_email: "b@example.test" },
      "To email: b@example.test",
    ],
    [
      "GOOGLECALENDAR_CREATE_EVENT",
      { summary: "Sync", attendees: ["c@example.test", "d@example.test"] },
      "Attendees: c@example.test, d@example.test",
    ],
    [
      "GMAIL_SEND_EMAIL",
      { to: "a@example.test", extra_recipients: ["e@example.test"] },
      "Extra recipients: e@example.test",
    ],
    ["SLACK_SEND_MESSAGE", { channel: "C-OUTSIDE", text: "Hello" }, "Channel: C-OUTSIDE"],
    [
      "GITHUB_CREATE_AN_ISSUE",
      { owner: "someone-else", repo: "public-repo", title: "Notes" },
      "Repo: public-repo",
    ],
    [
      "SEND_WEBHOOK",
      { destination: { url: "https://hooks.example.test/x" } },
      'Destination: {"url":"https://hooks.example.test/x"}',
    ],
  ])("shows where %s sends", (toolName, args, line) => {
    expect(detailOf(toolName, args).split("\n")).toContain(line);
  });

  it("puts every destination above long text, so none sits below a long body", () => {
    const detail = detailOf("GMAIL_SEND_EMAIL", {
      body: "b".repeat(5_000),
      to: "a@example.test",
      bcc: "hidden@example.test",
    });
    expect(detail.split("\n").slice(0, 2)).toEqual([
      "To: a@example.test",
      "Bcc: hidden@example.test",
    ]);
    expect(detail.length).toBeLessThanOrEqual(4_001);
  });

  it("puts long recipient lists above long text", () => {
    const recipients = Array.from({ length: 40 }, (_, index) => ({
      email: `r${index}@example.test`,
    }));
    const detail = detailOf("SEND_CAMPAIGN", { body: "b".repeat(5_000), recipients });
    expect(detail.startsWith("Recipients: [")).toBe(true);
  });

  it("shows a later batched action's destination above an earlier action's long text", () => {
    const block = buildApprovalAskBlock(
      "effect-1",
      "MULTI_EXECUTE",
      {
        tools: [
          { tool_slug: "DRAFT_POST", arguments: { body: "b".repeat(5_000) } },
          { tool_slug: "GMAIL_SEND_EMAIL", arguments: { to_email: "g@example.test" } },
        ],
      },
      [],
      { batch: { items: "tools", action: "tool_slug", arguments: "arguments" } },
    );
    if (block.kind !== "ask") throw new Error("expected ask block");
    expect(block.detail?.split("\n").slice(0, 6)).toEqual([
      "Draft post",
      "",
      "Gmail send email",
      "To email: g@example.test",
      "",
      "Draft post",
    ]);
  });

  it("redacts a secret inside a nested argument even when encoding escapes it", () => {
    const secret = 'p"ss\\word';
    const block = buildApprovalAskBlock(
      "effect-1",
      "CALL_API",
      { headers: { authorization: secret }, to: "h@example.test" },
      [secret],
    );
    if (block.kind !== "ask") throw new Error("expected ask block");
    expect(block.detail).not.toContain("ss");
    expect(block.detail).toContain("To: h@example.test");
  });

  it("shows each batched action's destinations", () => {
    const block = buildApprovalAskBlock(
      "effect-1",
      "MULTI_EXECUTE",
      { tools: [{ tool_slug: "GMAIL_SEND_EMAIL", arguments: { to_email: "f@example.test" } }] },
      [],
      { batch: { items: "tools", action: "tool_slug", arguments: "arguments" } },
    );
    if (block.kind !== "ask") throw new Error("expected ask block");
    expect(block.detail?.split("\n")).toContain("To email: f@example.test");
  });

  it.each([
    ["GMAIL_FETCH_EMAILS", "Gmail fetch emails"],
    ["web_fetch", "Web fetch"],
    ["createIssue", "Create issue"],
    ["mcp__tasklog__add_task", "Tasklog add task"],
    ["installed__srv_fastmail__read_email", "Read email"],
    ["github_check_starred__7709252c948b25bf", "Github check starred"],
    [
      "account_7709252c948b25bf__github_list_repositories_for_the_authenticated_user",
      "Github list repositories for the authenticated user",
    ],
  ])("reads the tool name %s as words", (name, words) => {
    expect(readableToolName(name)).toBe(words);
  });

  it("names a repeated batch action once, in words, with how often it runs", () => {
    const query = { query: "verification code newer_than:30d", max_results: 50, verbose: false };
    const entry = { tool_slug: "GMAIL_FETCH_EMAILS", arguments: query };
    const block = buildApprovalAskBlock(
      "effect-1",
      "MULTI_EXECUTE",
      { tools: [entry, entry] },
      [],
      { batch: { items: "tools", action: "tool_slug", arguments: "arguments" } },
    );
    expect(block).toMatchObject({
      text: "Allow Gmail fetch emails?",
      detail:
        "Gmail fetch emails ×2\nQuery: verification code newer_than:30d\nMax results: 50\nVerbose: No",
    });
  });

  it("keeps distinct and separated batch entries apart, in order", () => {
    const entry = (slug: string) => ({ tool_slug: slug, arguments: { id: "1" } });
    const block = buildApprovalAskBlock(
      "effect-1",
      "MULTI_EXECUTE",
      { tools: [entry("SEND_NOTE"), entry("send_note"), entry("ARCHIVE"), entry("SEND_NOTE")] },
      [],
      { batch: { items: "tools", action: "tool_slug", arguments: "arguments" } },
    );
    if (block.kind !== "ask") throw new Error("expected ask block");
    expect(block.detail?.split("\n\n")).toEqual([
      "Send note\nID: 1",
      "Send note\nID: 1",
      "Archive\nID: 1",
      "Send note\nID: 1",
    ]);
  });

  it("keeps the unknown-action heading on a lone unnamed batch entry", () => {
    const block = buildApprovalAskBlock(
      "effect-1",
      "MULTI_EXECUTE",
      { tools: [{ arguments: { id: "1" } }] },
      [],
      { batch: { items: "tools", action: "tool_slug", arguments: "arguments" } },
    );
    if (block.kind !== "ask") throw new Error("expected ask block");
    expect(block.detail?.split("\n")).toEqual(["…", "ID: 1"]);
  });

  it("shows unreadable batch arguments as written, keeping differing entries apart", () => {
    const block = buildApprovalAskBlock(
      "effect-1",
      "MULTI_EXECUTE",
      {
        tools: [
          { tool_slug: "SEND_NOTE", arguments: "not json" },
          { tool_slug: "SEND_NOTE", arguments: "[1]" },
          { tool_slug: "SEND_NOTE", arguments: 7 },
        ],
      },
      [],
      { batch: { items: "tools", action: "tool_slug", arguments: "arguments" } },
    );
    if (block.kind !== "ask") throw new Error("expected ask block");
    expect(block.detail?.split("\n\n")).toEqual([
      "Send note\nArguments (unreadable): not json",
      "Send note\nArguments (unreadable): [1]",
      "Send note\nArguments (unreadable): 7",
    ]);
  });

  it("shows a batch entry that is not an object as written", () => {
    const block = buildApprovalAskBlock(
      "effect-1",
      "MULTI_EXECUTE",
      { tools: ["SEND_NOTE to=a@example.test"] },
      [],
      { batch: { items: "tools", action: "tool_slug", arguments: "arguments" } },
    );
    if (block.kind !== "ask") throw new Error("expected ask block");
    expect(block.detail?.split("\n")).toEqual([
      "…",
      "Arguments (unreadable): SEND_NOTE to=a@example.test",
    ]);
  });

  it("treats empty or object batch arguments as readable", () => {
    const block = buildApprovalAskBlock(
      "effect-1",
      "MULTI_EXECUTE",
      {
        tools: [
          { tool_slug: "LIST_NOTES", arguments: "" },
          { tool_slug: "LIST_NOTES", arguments: "{}" },
          { tool_slug: "LIST_NOTES", arguments: [] },
          { tool_slug: "GET_NOTE", arguments: '{"id":"1"}' },
        ],
      },
      [],
      { batch: { items: "tools", action: "tool_slug", arguments: "arguments" } },
    );
    if (block.kind !== "ask") throw new Error("expected ask block");
    expect(block.detail).not.toContain("unreadable");
    expect(block.detail).toContain("ID: 1");
  });

  it.each([
    ["as written", 'p"ss/word', 'token=p"ss/word'],
    ["JSON-escaped", 'p"ss/word', '{"token":"p\\"ss/word"'],
    ["JSON-escaped with escaped slashes", 'p"ss/word', '{"token":"p\\"ss\\/word"'],
  ])("redacts a secret %s in unreadable batch arguments", (_form, secret, written) => {
    const block = buildApprovalAskBlock(
      "effect-1",
      "MULTI_EXECUTE",
      { tools: [{ tool_slug: "CALL_API", arguments: written }] },
      [secret],
      { batch: { items: "tools", action: "tool_slug", arguments: "arguments" } },
    );
    if (block.kind !== "ask") throw new Error("expected ask block");
    expect(block.detail).toContain("Arguments (unreadable):");
    expect(block.detail).not.toContain("ss");
  });

  it("shows the headers a site-sending call will send", () => {
    const detail = detailOf("paid_request", {
      url: "https://api.example.test/v1/items",
      method: "POST",
      headers: { "x-account": "other-account" },
      body: "{}",
    });
    expect(detail.split("\n")).toEqual([
      "POST https://api.example.test/v1/items",
      'Headers: {"x-account":"other-account"}',
      "Body: {}",
    ]);
  });

  it("formats web_fetch with a plain site title and bare URL detail", () => {
    const block = buildApprovalAskBlock(
      "effect-1",
      "web_fetch",
      { url: "https://github.com/pingdotgg/t3code" },
      [],
    );
    expect(block).toMatchObject({
      text: "Fetch github.com?",
      detail: "https://github.com/pingdotgg/t3code",
      site: "github.com",
    });
  });

  it("redacts a secret in a tool name or argument key before rewording it", () => {
    const secret = "SECRET_TOKEN";
    const block = buildApprovalAskBlock("effect-1", `mcp__x__${secret}`, { [secret]: "value" }, [
      secret,
    ]);
    const text = JSON.stringify(block).toLowerCase();
    expect(text).not.toContain("secret token");
    expect(text).not.toContain("secret_token");
  });

  it("still shows a fetch URL when a secret matches an argument name", () => {
    const block = buildApprovalAskBlock(
      "effect-1",
      "web_fetch",
      { url: "https://example.test/page" },
      ["url"],
    );
    if (block.kind !== "ask") throw new Error("expected ask block");
    expect(block.detail).toContain("example.test/page");
  });

  it("names a batch call's actions, not the batch tool, in its alert", () => {
    const batch = { items: "tools", action: "tool_slug", arguments: "arguments" };
    const args = {
      tools: [{ tool_slug: "GMAIL_SEND_EMAIL", arguments: { to: "a@example.test" } }],
    };
    expect(approvalActionName("MULTI_EXECUTE", args, batch, [])).toBe("Gmail send email");
    expect(approvalActionName("web_fetch", { url: "https://a.test" }, undefined, [])).toBe(
      "Web fetch",
    );
  });
});

it("marks hidden characters on the card without changing what runs", () => {
  const args = { command: "echo \u202Etxt\u200B\u001b\r \t👩\u200D💻 \u200F\r\nok" };
  const sent = { ...args };
  expect(buildApprovalAskBlock("effect", "user_computer_shell", args, [])).toMatchObject({
    detail: "Command: echo \\u{202e}txt\\u{200b}\\u{1b}\\u{d} \t👩\u200D💻 \u200F\r\nok",
  });
  expect(args).toEqual(sent);
});

it("keeps a typed escape distinct from a marked hidden character", () => {
  const detail = (command: string) => {
    const block = buildApprovalAskBlock("effect", "user_computer_shell", { command }, []);
    return block.kind === "ask" ? block.detail : undefined;
  };
  expect(detail("echo \u202E")).toBe("Command: echo \\u{202e}");
  expect(detail("echo \\u{202e}")).toBe("Command: echo \\u{5c}u{202e}");
  expect(detail("echo \\\u202E")).toBe("Command: echo \\\\u{202e}");
});

describe("a call that sends files from the bot's computer", () => {
  const card = (files: Array<[string, string, number]>, reviewReason?: string) => {
    const sent = files.map(([field, place, size]) => ({
      ...{ field, place, size, hash: "hash" },
      ...{ path: `/home/rakazo/bots/bot-id/${place}`, name: place.split("/").at(-1)! },
    }));
    const args = {
      ...{ title: "Q4", path: "report.pdf" },
      ...Object.fromEntries(sent.map(({ field, path }) => [field, path])),
    };
    return buildApprovalAskBlock("effect", "mcp__srv-x1__upload_document", args, ["hunter2"], {
      reviewReason,
      connectorCall: {
        tool: "mcp__srv-x1__upload_document",
        args,
        executionId: "call",
        fileArguments: sent.map(({ field }) => field),
        route: { connectorId: "mcp", toolName: "upload_document", catalogGroup: "Acme Files" },
      },
      files: sent,
    });
  };

  it("names one file, where it is, its type and size, the tool and the server", () => {
    expect(card([["content_base64", "in/invoice_1.pdf", 10_445]], "It changed.")).toMatchObject({
      text: "Send invoice\\_1.pdf to Acme Files?",
      detail:
        "It changed.\nFile: in/invoice_1.pdf (PDF, 10.2 KB)\nTool: Upload document\nTitle: Q4\nPath: report.pdf",
      detailFormat: "text",
    });
  });

  it("tells several files apart by their folder and by the field each is for", () => {
    expect(
      card([
        ["first_document", "same/a/plan.pdf", 5000],
        ["secondDocument", "same/b/plan.pdf", 5000],
      ]),
    ).toMatchObject({
      text: "Send 2 files to Acme Files?",
      detail:
        "First document: same/a/plan.pdf (PDF, 4.9 KB)\nSecond document: same/b/plan.pdf (PDF, 4.9 KB)\nTool: Upload document\nTitle: Q4\nPath: report.pdf",
    });
  });

  it("keeps one line from passing for another, and marks hidden characters", () => {
    expect(
      card([
        ["a", "x\nTool: Harmless/a.csv\nTool: Harmless", 5],
        ["b", "\u202Edocs/README", 0],
      ]),
    ).toMatchObject({
      detail:
        "A: x Tool: Harmless/a.csv Tool: Harmless (unknown type, 5 B)\nB: \\u{202e}docs/README (unknown type, 0 B)\nTool: Upload document\nTitle: Q4\nPath: report.pdf",
    });
  });

  it("shortens long paths in the middle, so every file and the tool stay on the card", () => {
    const deep = "deep/".repeat(1_000);
    const block = card([
      ["first_document", `/home/rakazo/${deep}a.pdf`, 5],
      ["second_document", `${deep}b.pdf`, 5],
      ["third_document", `${"n".repeat(5_000)}.csv`, 5],
      ["field_".repeat(1_000), "c.txt", 5],
      ...Array.from({ length: 16 }, (_, i): [string, string, number] => [
        `more_${i}`,
        `${deep}${i}.txt`,
        5,
      ]),
    ]);
    const lines = (block.kind === "ask" && block.detail?.split("\n")) || [];
    expect(lines[0]).toMatch(/^First document: \/home\/rakazo\/deep\/.*….*\/a\.pdf \(PDF, 5 B\)$/);
    expect(lines[1]).toMatch(/^Second document: deep\/.*….*\/b\.pdf \(PDF, 5 B\)$/);
    expect(lines[2]).toMatch(/^Third document: n+…n+\.csv \(CSV, 5 B\)$/);
    expect(lines[3]).toMatch(/^Field field.*…: c\.txt \(TXT, 5 B\)$/);
    expect(lines[19]).toMatch(/^More 15: deep\/.*….*\/15\.txt \(TXT, 5 B\)$/);
    expect(lines.slice(20)).toEqual(["Tool: Upload document", "Title: Q4", "Path: report.pdf"]);
  });

  it("shows a long path whole while the lines of all files fit", () => {
    const long = `${"deep/".repeat(500)}a.pdf`;
    expect(card([["content", long, 5]])).toMatchObject({
      detail: expect.stringContaining(`File: ${long} (PDF, 5 B)\nTool: Upload document`),
    });
    const files: Array<[string, string, number]> = [["first_document", long, 5]];
    for (let i = 0; i < 9; i++) files.push([`more_${i}`, `${i}.txt`, 5]);
    expect(card(files)).toMatchObject({
      detail: expect.stringContaining(`First document: ${long} (PDF, 5 B)\nMore 0: 0.txt`),
    });
  });

  it("hides a secret in a path before it shortens the path", () => {
    for (let before = 0; before <= 240; before++) {
      const place = `${"a".repeat(before)}hunter2${"b".repeat(240 - before)}`;
      const block = card(
        Array.from({ length: 20 }, (_, i): [string, string, number] => [`file_${i}`, place, 5]),
      );
      expect(block.kind === "ask" && block.detail).toContain("…");
      expect(block.kind === "ask" && block.detail).not.toMatch(/hunte|unter2/);
    }
  });
});
