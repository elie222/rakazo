import type { Api, AssistantMessage, Context, Model, Models } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { describe, expect, it, vi } from "vitest";
import { LOCAL_PROVIDER_ID } from "./models/pi-local-provider-id.js";
import type { CapturedWireCall } from "./pi-prompt-suggestion.js";
import {
  buildPromptSuggestionSampler,
  canBuildPromptSuggestionSampler,
  cleanPromptSuggestion,
} from "./pi-prompt-suggestion.js";
import type { RuntimeModelTarget } from "./pi-runtime-models.js";

function assistantMessage(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "Done! Approve both logins and I will merge." }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-opus-5-6",
    usage: {
      input: 100,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 120,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 1,
    ...overrides,
  };
}

function makeWireCall(options: {
  provider?: string;
  supportsMidConvoEffort?: boolean;
  reasoning?: "low" | "medium" | "high";
  responseMessage?: AssistantMessage;
}): { wireCall: CapturedWireCall; streamSpy: ReturnType<typeof vi.fn> } {
  const provider = options.provider ?? "anthropic";
  const reply =
    options.responseMessage ??
    assistantMessage({
      content: [{ type: "text", text: "approved both, go ahead" }],
    });
  const streamSpy = vi.fn(
    (_model: Model<Api>, _context: Context, _opts?: Record<string, unknown>) => {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({ type: "done", reason: "stop", message: reply });
      });
      return stream;
    },
  );
  const model = {
    id: "claude-opus-5-6",
    name: "Claude Opus 5.6",
    api: "anthropic-messages",
    provider,
    baseUrl: "https://api.anthropic.com",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 16_384,
    ...(options.supportsMidConvoEffort ? { compat: { supportsMidConvoEffort: true } } : {}),
  } as unknown as Model<Api>;

  const target = {
    config: { provider, id: model.id, apiKey: "test-key" },
    model,
    models: { streamSimple: streamSpy } as unknown as Models,
    apiKey: "test-key",
  } as unknown as RuntimeModelTarget;

  return {
    wireCall: {
      target,
      context: {
        systemPrompt: "You are helpful.",
        messages: [{ role: "user", content: "merge PR #116", timestamp: 0 }],
        tools: [],
      },
      options: {
        apiKey: "test-key",
        reasoning: options.reasoning,
      },
      shortTrailingCache: false,
    },
    streamSpy,
  };
}

describe("cleanPromptSuggestion", () => {
  it("normalizes whitespace and accepts non-English suggestions", () => {
    expect(cleanPromptSuggestion("  approved both,\n  go ahead  ")).toBe("approved both, go ahead");
    expect(cleanPromptSuggestion("תמשיך עם המיזוג")).toBe("תמשיך עם המיזוג");
  });

  it("rejects NO_RESPONSE, blank/punctuation-only, control chars, and overly long text", () => {
    expect(cleanPromptSuggestion("NO_RESPONSE")).toBeNull();
    expect(cleanPromptSuggestion("  no_response  ")).toBeNull();
    expect(cleanPromptSuggestion("...")).toBeNull();
    expect(cleanPromptSuggestion("—")).toBeNull();
    expect(cleanPromptSuggestion("hello\u0007world")).toBeNull();
    expect(cleanPromptSuggestion("a".repeat(161))).toBeNull();
  });
});

describe("canBuildPromptSuggestionSampler", () => {
  it("requires cached tokens, clean stop with text, no tool calls, and non-local provider", () => {
    const { wireCall } = makeWireCall({});
    const terminal = assistantMessage();
    expect(
      canBuildPromptSuggestionSampler({
        wireCall,
        terminalMessage: terminal,
        lastCallCacheTokens: 500,
      }),
    ).toBe(true);
    expect(
      canBuildPromptSuggestionSampler({
        wireCall,
        terminalMessage: terminal,
        lastCallCacheTokens: 0,
      }),
    ).toBe(false);
    expect(
      canBuildPromptSuggestionSampler({
        wireCall,
        terminalMessage: assistantMessage({
          content: [{ type: "toolCall", id: "tc-1", name: "shell", arguments: {} }],
        }),
        lastCallCacheTokens: 500,
      }),
    ).toBe(false);
    expect(
      canBuildPromptSuggestionSampler({
        wireCall: makeWireCall({ provider: LOCAL_PROVIDER_ID }).wireCall,
        terminalMessage: terminal,
        lastCallCacheTokens: 500,
      }),
    ).toBe(false);
  });
});

describe("buildPromptSuggestionSampler", () => {
  it("lowers effort to low only when supportsMidConvoEffort is true and keeps it otherwise", async () => {
    const midConvo = makeWireCall({ supportsMidConvoEffort: true, reasoning: "high" });
    const sampler1 = buildPromptSuggestionSampler({
      wireCall: midConvo.wireCall,
      terminalMessage: assistantMessage(),
      lastCallCacheTokens: 1_000,
      runId: "run-1",
    });
    expect(await sampler1(new AbortController().signal)).toBe("approved both, go ahead");
    expect(midConvo.streamSpy.mock.calls[0]?.[2]?.reasoning).toBe("low");
    expect(midConvo.streamSpy.mock.calls[0]?.[2]?.maxTokens).toBe(2_048);

    const legacy = makeWireCall({ supportsMidConvoEffort: false, reasoning: "high" });
    const sampler2 = buildPromptSuggestionSampler({
      wireCall: legacy.wireCall,
      terminalMessage: assistantMessage(),
      lastCallCacheTokens: 1_000,
      runId: "run-2",
    });
    expect(await sampler2(new AbortController().signal)).toBe("approved both, go ahead");
    expect(legacy.streamSpy.mock.calls[0]?.[2]?.reasoning).toBe("high");
  });

  it("discards replies that try to invoke a tool", async () => {
    const withTool = makeWireCall({
      responseMessage: assistantMessage({
        content: [
          { type: "text", text: "running..." },
          { type: "toolCall", id: "tc-2", name: "shell", arguments: {} },
        ],
      }),
    });
    const sampler = buildPromptSuggestionSampler({
      wireCall: withTool.wireCall,
      terminalMessage: assistantMessage(),
      lastCallCacheTokens: 1_000,
      runId: "run-3",
    });
    expect(await sampler(new AbortController().signal)).toBeNull();
  });
});
