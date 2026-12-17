import type { AssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
  isAnsweredOnResumeCall,
  isAnsweredOnResumeResult,
} from "../../runs/turn/answered-on-resume.js";
import { providerToolCallId, runToolCallIds } from "../../runs/turn/tool-call-ids.js";
import {
  restoreTurnCheckpoint,
  resumingTurnCheckpointCalls,
} from "../../runs/turn/turn-checkpoint.js";
import { buildTurnCheckpoint, serializeCapturedTurnCheckpoint } from "./pi-runtime-checkpoint.js";
import { HISTORY_ASSISTANT, NO_USAGE } from "./pi-runtime-history.js";

const ask = { question: "Which plan?", options: ["Basic", "Pro"] };

it("resumes a deferred script child before unstarted siblings without repeating earlier actions", () => {
  const parent: AssistantMessage = {
    ...HISTORY_ASSISTANT,
    role: "assistant",
    usage: structuredClone(NO_USAGE),
    stopReason: "toolUse",
    timestamp: 1,
    content: [
      { type: "toolCall", id: "before", name: "inbox", arguments: {} },
      { type: "toolCall", id: "script", name: "code_mode", arguments: { code: "return 1" } },
      { type: "text", text: "Then I will archive the message." },
      { type: "thinking", thinking: "Continue", thinkingSignature: "signed" },
      { type: "toolCall", id: "after", name: "archive", arguments: {} },
    ],
  };
  const child = { name: "save_draft", arguments: { body: "Today" } };
  const executionKey = JSON.stringify(["code", "script", 2]);
  const model = { provider: "test", id: "test" };
  const checkpoint = buildTurnCheckpoint({
    stateMessages: [
      parent,
      {
        role: "toolResult",
        toolName: "inbox",
        toolCallId: "before",
        isError: false,
        content: [],
        timestamp: 2,
      },
    ],
    scriptExecution: {
      id: "script",
      completed: [{ name: "lookup", failed: false }],
      pending: child,
    },
    restoringCalls: false,
    tools: [],
    pendingToolCallId: executionKey,
    toolCallCount: 3,
    mainModelConfig: model,
    provider: model.provider,
    modelId: model.id,
    systemPrompt: "",
    representedHistoryIds: new Set(),
  });
  const restored = restoreTurnCheckpoint(
    serializeCapturedTurnCheckpoint(checkpoint, new Map()),
    model,
  );
  // Keep the provider's signed blocks and narration with the calls they precede.
  expect(parent.content).toHaveLength(5);
  expect(restored.messages[0]).toEqual({
    ...parent,
    content: [
      ...parent.content.slice(0, 2),
      expect.objectContaining({ id: restored.pendingToolCallId, name: "use_tool" }),
      ...parent.content.slice(2),
    ],
  });
  expect(restored.pendingToolCallId).toMatch(/^[a-zA-Z0-9]{9}$/);
  const ids = runToolCallIds(restored.messages);
  expect(providerToolCallId(ids.provider, restored.pendingToolCallId)).toBe(executionKey);
  expect(resumingTurnCheckpointCalls(restored)).toMatchObject([
    { name: "use_tool", arguments: child, id: restored.pendingToolCallId },
    { name: "archive", id: "after" },
  ]);
});

describe("isAnsweredOnResumeCall", () => {
  it("keeps a direct question or takeover answered, and every other direct call runnable", () => {
    expect(isAnsweredOnResumeCall({ name: "ask_user", arguments: ask })).toBe(true);
    expect(
      isAnsweredOnResumeCall({ name: "request_takeover", arguments: { reason: "Sign in" } }),
    ).toBe(true);
    expect(isAnsweredOnResumeCall({ name: "list_files", arguments: { path: "notes" } })).toBe(
      false,
    );
  });

  it("treats use_tool as answered only when it names a question or takeover", () => {
    expect(
      isAnsweredOnResumeCall({ name: "use_tool", arguments: { name: "ask_user", arguments: ask } }),
    ).toBe(true);
    expect(
      isAnsweredOnResumeCall({
        name: "use_tool",
        arguments: { name: "request_takeover", arguments: { reason: "Sign in" } },
      }),
    ).toBe(true);
    expect(
      isAnsweredOnResumeCall({
        name: "use_tool",
        arguments: { name: "list_files", arguments: { path: "notes" } },
      }),
    ).toBe(false);
    expect(isAnsweredOnResumeCall({ name: "use_tool", arguments: { name: "ask_user" } })).toBe(
      true,
    );
  });

  it("reads the wrapped name from JSON text, including when the inner arguments are JSON text", () => {
    expect(
      isAnsweredOnResumeCall({
        name: "use_tool",
        arguments: JSON.stringify({ name: "ask_user", arguments: ask }),
      }),
    ).toBe(true);
    expect(
      isAnsweredOnResumeCall({
        name: "use_tool",
        arguments: JSON.stringify(JSON.stringify({ name: "request_takeover", arguments: {} })),
      }),
    ).toBe(true);
    expect(
      isAnsweredOnResumeCall({
        name: "use_tool",
        arguments: { name: "ask_user", arguments: JSON.stringify(ask) },
      }),
    ).toBe(true);
    expect(
      isAnsweredOnResumeCall({
        name: "use_tool",
        arguments: JSON.stringify({ name: "list_files", arguments: { path: "notes" } }),
      }),
    ).toBe(false);
    expect(isAnsweredOnResumeCall({ name: "use_tool", arguments: "not json" })).toBe(false);
    expect(isAnsweredOnResumeCall({ name: "use_tool", arguments: { name: 7 } })).toBe(false);
    const inherited = Object.create({ name: "ask_user" }) as { name?: string };
    expect(isAnsweredOnResumeCall({ name: "use_tool", arguments: inherited })).toBe(false);
  });
});

describe("isAnsweredOnResumeResult", () => {
  const messages = [
    {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "wrapped-ask",
          name: "use_tool",
          arguments: { name: "ask_user", arguments: JSON.stringify(ask) },
        },
        {
          type: "toolCall",
          id: "wrapped-list",
          name: "use_tool",
          arguments: JSON.stringify({ name: "list_files", arguments: { path: "notes" } }),
        },
      ],
    },
  ];

  it("recognises a direct result by its tool name", () => {
    expect(isAnsweredOnResumeResult({ role: "toolResult", toolName: "ask_user" }, [])).toBe(true);
    expect(isAnsweredOnResumeResult({ role: "toolResult", toolName: "request_takeover" }, [])).toBe(
      true,
    );
    expect(isAnsweredOnResumeResult({ role: "toolResult", toolName: "list_files" }, [])).toBe(
      false,
    );
    expect(isAnsweredOnResumeResult({ role: "user" }, messages)).toBe(false);
  });

  it("recognises a use_tool result only when that call wrapped a question or takeover", () => {
    expect(
      isAnsweredOnResumeResult(
        { role: "toolResult", toolName: "use_tool", toolCallId: "wrapped-ask" },
        messages,
      ),
    ).toBe(true);
    expect(
      isAnsweredOnResumeResult(
        { role: "toolResult", toolName: "use_tool", toolCallId: "wrapped-list" },
        messages,
      ),
    ).toBe(false);
    expect(
      isAnsweredOnResumeResult(
        { role: "toolResult", toolName: "use_tool", toolCallId: "missing" },
        messages,
      ),
    ).toBe(false);
  });
});
