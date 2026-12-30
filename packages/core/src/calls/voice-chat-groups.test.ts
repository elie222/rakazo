import type { ThreadMessage } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import {
  groupVoiceChats,
  latestSpokenCallReply,
  voiceChatDuration,
  voiceChatSummary,
} from "./voice-chat-groups.js";

let seq = 0;
function message(fields: Partial<ThreadMessage> & { role: ThreadMessage["role"] }): ThreadMessage {
  seq += 1;
  return {
    id: `message-${seq}`,
    threadId: "thread-1",
    seq,
    blocks: [{ kind: "text", text: "Hello" }],
    createdAt: new Date(Date.UTC(2026, 7, 16, 0, 0, seq)).toISOString(),
    ...fields,
  };
}

describe("groupVoiceChats", () => {
  it.each([0, 125])(
    "keeps an initial hang-up marker's metadata (%s seconds)",
    (durationSeconds) => {
      const marker = message({
        role: "bot",
        callId: "call-1",
        runId: "run-1",
        blocks: [
          {
            kind: "voice_call",
            callId: "call-1",
            title: "Deploy check",
            farewell: "Bye",
            durationSeconds,
          },
        ],
      });
      const [group] = groupVoiceChats([marker]);

      expect(group?.kind === "voiceChat" && group.marker).toBe(marker);
      expect(group?.kind === "voiceChat" && voiceChatSummary(group)).toBe("Deploy check");
      expect(group?.kind === "voiceChat" && voiceChatDuration(group)).toBe(durationSeconds);
      expect(latestSpokenCallReply([marker], "call-1")).toBeUndefined();
    },
  );

  it.each([false, true])(
    "closes a segment that starts with a hang-up marker (typed break: %s)",
    (typedBreak) => {
      const opening = message({ role: "user", callId: "call-1", runId: "run-1" });
      const typed = message({ role: "user" });
      const marker = message({
        role: "bot",
        callId: "call-1",
        runId: "run-1",
        blocks: [
          {
            kind: "voice_call",
            callId: "call-1",
            title: "Deploy check",
            farewell: "Bye",
            durationSeconds: 125,
          },
        ],
      });
      const wrapUp = message({ role: "bot", runId: "run-1" });
      const page = [...(typedBreak ? [opening, typed] : []), marker, wrapUp];
      const items = groupVoiceChats(page);
      const group = items.at(-2);

      expect(items.map((item) => item.kind)).toEqual(
        typedBreak ? ["voiceChat", "message", "voiceChat", "message"] : ["voiceChat", "message"],
      );
      expect(group?.kind === "voiceChat" && group.messages).toEqual([marker]);
      expect(group?.kind === "voiceChat" && group.marker).toBe(marker);
      expect(items.at(-1)).toEqual({ kind: "message", message: wrapUp });
      expect(latestSpokenCallReply(page, "call-1")).toBeUndefined();

      if (!typedBreak) {
        const [expanded] = groupVoiceChats([opening, ...page]);
        expect(expanded?.kind === "voiceChat" && expanded.key).toBe(
          group?.kind === "voiceChat" && group.key,
        );
        expect(expanded?.kind === "voiceChat" && expanded.marker).toBe(marker);
        expect(expanded?.kind === "voiceChat" && voiceChatSummary(expanded)).toBe("Deploy check");
        expect(expanded?.kind === "voiceChat" && voiceChatDuration(expanded)).toBe(125);
      }
    },
  );

  it.each(["ringing", "missed", "answered"] as const)(
    "keeps the calling run's chat reply outside a %s request",
    (status) => {
      const request = message({
        role: "bot",
        callId: "call-1",
        runId: "request-run",
        blocks: [
          {
            kind: "call_request",
            callId: "call-1",
            status,
            reason: "Review",
            opening: "Ready?",
            expiresAt: "2026-10-15T00:00:45Z",
          },
        ],
      });
      const reply = message({ role: "bot", runId: "request-run" });
      const spoken = message({ role: "user", callId: "call-1", runId: "voice-run" });
      const spokenReply = message({ role: "bot", runId: "voice-run" });
      expect(
        groupVoiceChats([request, reply, spoken, spokenReply]).map((item) => item.kind),
      ).toEqual(["voiceChat", "message", "voiceChat"]);
    },
  );

  it("keeps two calls in separate groups", () => {
    const items = groupVoiceChats([
      message({ role: "user", callId: "call-1" }),
      message({ role: "user", callId: "call-2" }),
    ]);

    expect(items.map((item) => item.kind)).toEqual(["voiceChat", "voiceChat"]);
    expect(items.flatMap((item) => (item.kind === "voiceChat" ? [item.callId] : []))).toEqual([
      "call-1",
      "call-2",
    ]);
  });

  it("breaks a group when a typed message lands between call turns", () => {
    const items = groupVoiceChats([
      message({ role: "user", callId: "call-1" }),
      message({ role: "user" }),
      message({ role: "user", callId: "call-1" }),
    ]);

    expect(items.map((item) => item.kind)).toEqual(["voiceChat", "message", "voiceChat"]);
  });

  it("does not speak a typed concurrent reply into the call", () => {
    const callTurn = message({ role: "user", callId: "call-1", runId: "run-1" });
    const callReply = message({ role: "bot", runId: "run-1" });
    const typed = message({ role: "user", runId: "run-1" });
    const typedReply = message({
      role: "bot",
      runId: "run-1",
      blocks: [{ kind: "text", text: "Typed answer" }],
    });

    expect(latestSpokenCallReply([callTurn, callReply], "call-1")?.id).toBe(callReply.id);
    expect(latestSpokenCallReply([callTurn, callReply, typed, typedReply], "call-1")?.id).toBe(
      callReply.id,
    );
  });

  it("stops offering a spoken reply once the hang-up marker closed the card", () => {
    const callTurn = message({ role: "user", callId: "call-1", runId: "run-1" });
    const callReply = message({ role: "bot", runId: "run-1" });
    const marker = message({
      role: "bot",
      runId: "run-1",
      callId: "call-1",
      blocks: [{ kind: "voice_call", callId: "call-1", title: "Done", farewell: "Bye" }],
    });
    const wrapUp = message({
      role: "bot",
      runId: "run-1",
      blocks: [{ kind: "text", text: "Here is the list" }],
    });

    expect(latestSpokenCallReply([callTurn, callReply, marker, wrapUp], "call-1")).toBeUndefined();
  });

  it("numbers the segments a typed message split a call into, and keeps them across pages", () => {
    const opening = message({ role: "user", callId: "call-1" });
    const resumed = message({ role: "user", callId: "call-1" });
    const page = [opening, message({ role: "user" }), resumed];

    expect(
      groupVoiceChats(page).flatMap((item) => (item.kind === "voiceChat" ? [item.key] : [])),
    ).toEqual(["call:call-1", "call:call-1:2"]);

    // An older page lands in front and extends the first segment: the keys hold.
    const older = [message({ role: "bot", callId: "call-1" }), ...page];
    expect(
      groupVoiceChats(older).flatMap((item) => (item.kind === "voiceChat" ? [item.key] : [])),
    ).toEqual(["call:call-1", "call:call-1:2"]);
  });

  it("joins the bot reply to the call by runId", () => {
    const items = groupVoiceChats([
      message({ role: "user", callId: "call-1", runId: "run-1" }),
      message({ role: "bot", runId: "run-1" }),
      message({ role: "user" }),
    ]);

    expect(items).toHaveLength(2);
    expect(items[0]?.kind === "voiceChat" && items[0].messages).toHaveLength(2);
    expect(items[1]?.kind).toBe("message");
  });

  it("leaves a typed message and its reply out of the card even on the call's run", () => {
    const items = groupVoiceChats([
      message({ role: "user", callId: "call-1", runId: "run-1" }),
      message({ role: "bot", runId: "run-1" }),
      message({ role: "user", runId: "run-1" }),
      message({ role: "bot", runId: "run-1" }),
    ]);

    expect(items.map((item) => item.kind)).toEqual(["voiceChat", "message", "message"]);
    expect(items[0]?.kind === "voiceChat" && items[0].messages).toHaveLength(2);
  });

  it("closes the group at the call marker and leaves later work of that run outside", () => {
    const items = groupVoiceChats([
      message({ role: "user", callId: "call-1", runId: "run-1" }),
      message({ role: "bot", runId: "run-1" }),
      message({
        role: "bot",
        runId: "run-1",
        blocks: [{ kind: "voice_call", callId: "call-1", title: "Made a list", farewell: "Bye" }],
      }),
      message({
        role: "bot",
        runId: "run-1",
        blocks: [{ kind: "text", text: "Here is the list" }],
      }),
    ]);

    const group = items[0];
    expect(items.map((item) => item.kind)).toEqual(["voiceChat", "message"]);
    expect(group?.kind === "voiceChat" && group.messages).toHaveLength(3);
    expect(group?.kind === "voiceChat" && group.marker?.id).toBe(
      group?.kind === "voiceChat" ? group.messages[2]?.id : undefined,
    );
  });
});

describe("voiceChatSummary", () => {
  it("does not leave half an emoji at the end of a long sentence", () => {
    const [group] = groupVoiceChats([
      message({ role: "user", callId: "call-1", runId: "run-1" }),
      message({
        role: "bot",
        runId: "run-1",
        blocks: [{ kind: "text", text: `${"a".repeat(118)}😀${"b".repeat(10)}` }],
      }),
    ]);
    const summary = group?.kind === "voiceChat" && voiceChatSummary(group);
    expect(summary).toBe(`${"a".repeat(118)}…`);
    expect(() => encodeURIComponent(summary || "")).not.toThrow();
  });

  it("takes the first sentence of the first spoken bot reply", () => {
    const [group] = groupVoiceChats([
      message({ role: "user", callId: "call-1", runId: "run-1" }),
      message({
        role: "bot",
        runId: "run-1",
        blocks: [{ kind: "text", text: "Deploy is green. I also restarted the worker." }],
      }),
    ]);

    expect(group?.kind === "voiceChat" && voiceChatSummary(group)).toBe("Deploy is green.");
  });

  it.each([false, true])("skips a call request before spoken replies (closed: %s)", (closed) => {
    const messages = [
      message({
        role: "bot",
        callId: "call-1",
        runId: "request-run",
        blocks: [
          {
            kind: "call_request",
            callId: "call-1",
            status: "answered",
            reason: "Review",
            opening: "Ready?",
            expiresAt: "2026-10-15T00:00:45Z",
          },
        ],
      }),
      message({ role: "user", callId: "call-1", runId: "voice-run" }),
      message({ role: "bot", runId: "voice-run", blocks: [{ kind: "text", text: "  " }] }),
      message({
        role: "bot",
        runId: "voice-run",
        blocks: [{ kind: "text", text: "Deploy is green. I also restarted the worker." }],
      }),
      message({
        role: "bot",
        runId: "voice-run",
        blocks: [{ kind: "text", text: "Later reply." }],
      }),
    ];
    if (closed)
      messages.push(
        message({
          role: "bot",
          runId: "voice-run",
          blocks: [{ kind: "voice_call", callId: "call-1", title: "", farewell: "Bye" }],
        }),
      );
    const [group] = groupVoiceChats(messages);
    expect(group?.kind === "voiceChat" && voiceChatSummary(group)).toBe("Deploy is green.");
  });

  it("leaves a call without spoken bot content empty", () => {
    const [group] = groupVoiceChats([
      message({ role: "user", callId: "call-1", runId: "voice-run" }),
      message({ role: "bot", runId: "voice-run", blocks: [{ kind: "text", text: "  " }] }),
      message({
        role: "bot",
        runId: "voice-run",
        blocks: [{ kind: "voice_call", callId: "call-1", title: "", farewell: "Bye" }],
      }),
    ]);
    expect(group?.kind === "voiceChat" && voiceChatSummary(group)).toBe("");
  });

  it("prefers the title the bot hung up with", () => {
    const [group] = groupVoiceChats([
      message({ role: "user", callId: "call-1", runId: "run-1" }),
      message({
        role: "bot",
        runId: "run-1",
        blocks: [{ kind: "text", text: "Deploy is green. I also restarted the worker." }],
      }),
      message({
        role: "bot",
        runId: "run-1",
        blocks: [{ kind: "voice_call", callId: "call-1", title: "Deploy check", farewell: "Bye" }],
      }),
    ]);

    expect(group?.kind === "voiceChat" && voiceChatSummary(group)).toBe("Deploy check");
  });
});

describe("voiceChatDuration", () => {
  it("counts whole seconds between the first and last turn", () => {
    const start = message({ role: "user", callId: "call-1", runId: "run-1" });
    const end = message({ role: "bot", runId: "run-1" });
    const [group] = groupVoiceChats([start, end]);

    expect(group?.kind === "voiceChat" && voiceChatDuration(group)).toBe(
      Math.round((Date.parse(end.createdAt) - Date.parse(start.createdAt)) / 1000),
    );
  });

  it("prefers the connected time the caller recorded on the marker", () => {
    const start = message({ role: "user", callId: "call-1", runId: "run-1" });
    const end = message({
      role: "bot",
      runId: "run-1",
      blocks: [
        { kind: "voice_call", callId: "call-1", title: "", farewell: "", durationSeconds: 83 },
      ],
    });
    const [group] = groupVoiceChats([start, end]);

    expect(group?.kind === "voiceChat" && voiceChatDuration(group)).toBe(83);
  });
});

describe("call input cards", () => {
  const turn = () => message({ role: "user", callId: "call-1", runId: "run-1" });
  const approval = (runId = "run-1") =>
    message({
      role: "bot",
      runId,
      blocks: [
        {
          kind: "ask",
          text: "Allow this action?",
          status: "pending",
          approvalEffectId: "effect-1",
          actions: [
            { id: "allow", label: "Allow once" },
            { id: "deny", label: "Deny" },
          ],
        },
      ],
    });
  const marker = () =>
    message({
      role: "bot",
      callId: "call-1",
      blocks: [{ kind: "voice_call", callId: "call-1", title: "Testing", farewell: "" }],
    });

  it("keeps a spoken approval actionable and its follow-up after it", () => {
    const asked = turn();
    const card = approval();
    const reply = message({ role: "bot", runId: "run-1" });
    const end = marker();
    expect(latestSpokenCallReply([asked, card], "call-1")).toBe(card);
    expect(latestSpokenCallReply([asked, card, reply], "call-1")).toBe(reply);
    expect(groupVoiceChats([asked, card, reply, end])).toMatchObject([
      { key: "call:call-1", messages: [asked] },
      { kind: "message", message: card },
      { key: "call:call-1:2", messages: [reply, end], marker: end },
    ]);
  });

  it("recognizes the run when a page starts with an approval carrying the call id", () => {
    const card = { ...approval(), callId: "call-1" };
    const reply = message({ role: "bot", runId: "run-1" });
    expect(groupVoiceChats([card, reply])).toMatchObject([
      { kind: "message", message: card },
      { key: "call:call-1", messages: [reply] },
    ]);
  });

  it("starts a new segment when the call resumes after another run's approval", () => {
    const first = turn();
    const card = approval("other-run");
    const next = turn();
    expect(groupVoiceChats([first, card, next])).toMatchObject([
      { key: "call:call-1", messages: [first] },
      { kind: "message", message: card },
      { key: "call:call-1:2", messages: [next] },
    ]);
  });

  it("shows both pending cards without creating a separate card just for hang-up", () => {
    const asked = turn();
    const mcp = message({
      role: "bot",
      runId: "run-1",
      blocks: [
        {
          kind: "mcp_approval",
          name: "Calendar",
          serverId: "server-1",
          transport: "stdio",
          endpoint: null,
          needsOAuth: false,
          status: "pending",
        },
      ],
    });
    const question = message({
      role: "bot",
      runId: "run-1",
      blocks: [
        {
          kind: "tool_question",
          status: "pending",
          publicKey: "key",
          expiresAt: "2099-12-10T12:00:00Z",
          question: { source: "Calendar", message: "Continue?", fields: [] },
        },
      ],
    });
    const end = marker();
    expect(groupVoiceChats([asked, mcp, question, end])).toMatchObject([
      { messages: [asked, end], marker: end },
      { kind: "message", message: mcp },
      { kind: "message", message: question },
    ]);
  });

  it("keeps answered approvals and ordinary spoken questions inside the call", () => {
    const asked = turn();
    const answered = approval();
    const block = answered.blocks[0];
    if (block?.kind !== "ask") throw new Error("Expected an approval");
    block.status = "answered";
    block.answer = "allow";
    const question = message({
      role: "bot",
      runId: "run-1",
      blocks: [{ kind: "ask", status: "pending", text: "What time?" }],
    });
    const messages = [asked, answered, question];
    expect(groupVoiceChats(messages)).toMatchObject([{ kind: "voiceChat", messages }]);
  });

  it("keeps expired or dismissed cards inside the call", () => {
    const asked = turn();
    const expiredApproval = approval();
    const askBlock = expiredApproval.blocks[0];
    if (askBlock?.kind !== "ask") throw new Error("Expected an approval");
    askBlock.expired = true;
    const expiredQuestion = message({
      role: "bot",
      runId: "run-1",
      blocks: [
        {
          kind: "tool_question",
          status: "pending",
          publicKey: "key",
          expiresAt: "2020-01-01T00:00:00Z",
          question: { source: "Calendar", message: "Continue?", fields: [] },
        },
      ],
    });
    const messages = [asked, expiredApproval, expiredQuestion];
    expect(groupVoiceChats(messages)).toMatchObject([{ kind: "voiceChat", messages }]);
  });
});
