import type * as AgentCore from "@earendil-works/pi-agent-core";
import type { AgentMessage, AgentOptions } from "@earendil-works/pi-agent-core";
import type {
  AssistantMessage,
  Context,
  Model,
  ModelThinkingLevel,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import { clampThinkingLevel } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { AgentRunRequest, AgentRuntimeEvent, ModelCallObserver } from "@rakazo/adapter-kit";
import { TransientModelError } from "@rakazo/adapter-kit";
import type * as Core from "@rakazo/core";
import {
  MODEL_CONTEXT_TOO_SMALL_ERROR,
  MODEL_REQUEST_LIMIT_ERROR,
  MODEL_REQUIRED_CONTEXT_ERROR,
  normalizeRunError,
  VERBATIM_TOOL_RESULT_TOO_LARGE_ERROR,
} from "@rakazo/core";
import type { Deferred } from "@rakazo/core/test-async";
import { deferred, flush } from "@rakazo/core/test-async";
import { getLogger } from "@rakazo/logging";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const providerState = vi.hoisted(() => ({
  models: new Map<string, Record<string, unknown>>(),
  credentialStores: [] as unknown[],
  stream: vi.fn(),
  agentOptions: undefined as AgentOptions | undefined,
  agent: undefined as AgentCore.Agent | undefined,
  delay: vi.fn<(delayMs: number, signal?: AbortSignal) => Promise<void>>(),
}));

vi.mock("@rakazo/core", async (importOriginal) => ({
  ...(await importOriginal<typeof Core>()),
  abortableDelay: providerState.delay,
}));

vi.mock("@earendil-works/pi-agent-core", async (importOriginal) => {
  const actual = await importOriginal<typeof AgentCore>();
  return {
    ...actual,
    Agent: class extends actual.Agent {
      constructor(options: AgentOptions) {
        super(options);
        providerState.agentOptions = options;
        providerState.agent = this;
      }
    },
  };
});

vi.mock("@earendil-works/pi-ai/providers/all", () => ({
  builtinModels: (options?: { credentials?: unknown }) => {
    if (options?.credentials) providerState.credentialStores.push(options.credentials);
    return {
      getModel: (provider: string, id: string) => providerState.models.get(`${provider}/${id}`),
      streamSimple: (...args: unknown[]) => providerState.stream(...args),
    };
  },
}));

vi.mock("./models/pi-local-provider.js", () => ({
  registerLocalProvider: (models: unknown) => models,
}));
vi.mock("./models/pi-openai-compatible-provider.js", () => ({
  OPENAI_COMPATIBLE_PROVIDER_ID: "openai-compatible",
  registerOpenAiCompatibleCatalog: (models: unknown) => models,
  registerOpenAiCompatibleRuntime: (models: unknown) => models,
}));

import { internalAgentToolResult } from "../../approvals/approval-effect.js";
import { sharedTokenPacer } from "../../models/endpoints/token-pacer.js";
import { estimateModelContextTokens } from "../../models/model-context.js";
import { IMAGE_RETURNING_COMPUTER_TOOLS } from "../../models/model-vision.js";
import { MISSING_TOOL_FINAL_RESPONSE_ERROR, PiAgentRuntime } from "./pi-runtime.js";
import { MODEL_STREAM_IDLE_TIMEOUT_MS, MODEL_STREAM_TIMEOUT_MS } from "./pi-runtime-limits.js";
import { PiJsonlSessionRecorder } from "./pi-session.js";
import { MODEL_STREAM_IDLE_TIMEOUT_MESSAGE } from "./stream/pi-runtime-stream.js";

const primary = model("provider-a", "primary", 32_768);
const backupA = model("provider-b", "backup-a", 8_192);
const backupB = model("provider-c", "backup-b", 16_384);

function model(provider: string, id: string, contextWindow: number): Model<"openai-completions"> {
  return {
    provider,
    id,
    name: id,
    api: "openai-completions",
    baseUrl: "https://models.invalid/v1",
    reasoning: false,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: Math.min(4_096, contextWindow),
  };
}

function message(
  target: Model<"openai-completions">,
  content: AssistantMessage["content"],
  stopReason: AssistantMessage["stopReason"],
  errorMessage?: string,
): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: target.api,
    provider: target.provider,
    model: target.id,
    usage: {
      input: 4,
      output: 2,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 6,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    ...(errorMessage ? { errorMessage } : {}),
    timestamp: Date.now(),
  };
}

function stream(_target: Model<"openai-completions">, response: AssistantMessage) {
  const result = new AssistantMessageEventStream();
  result.push({ type: "start", partial: { ...response, content: [], stopReason: "stop" } });
  if (response.stopReason === "error" || response.stopReason === "aborted") {
    result.push({
      type: "error",
      reason: response.stopReason,
      error: response,
    });
  } else if (response.content.some((part) => part.type === "toolCall")) {
    const call = response.content.find((part) => part.type === "toolCall");
    if (call?.type === "toolCall") {
      result.push({
        type: "toolcall_start",
        contentIndex: 0,
        partial: { ...response, content: [] },
      });
      result.push({
        type: "toolcall_end",
        contentIndex: 0,
        toolCall: call,
        partial: response,
      });
    }
    result.push({ type: "done", reason: "toolUse", message: response });
  } else {
    result.push({ type: "done", reason: "stop", message: response });
  }
  result.end(response);
  return result;
}

function countContextImages(context: { messages?: unknown[] }): number {
  let count = 0;
  for (const message of context.messages ?? []) {
    if (!message || typeof message !== "object" || !("content" in message)) continue;
    const content = (message as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    count += content.filter(
      (part) =>
        part !== null && typeof part === "object" && (part as { type?: unknown }).type === "image",
    ).length;
  }
  return count;
}

function request(fallbackModels: AgentRunRequest["model"][] = []): AgentRunRequest {
  return {
    botId: "bot",
    threadId: "thread",
    runId: "run",
    prompt: "Write the requested result",
    instructions: "Use tools when useful.",
    history: [],
    tools: [
      {
        name: "write_effect",
        description: "Write one external effect.",
        inputSchema: {
          type: "object",
          properties: { value: { type: "string" } },
          required: ["value"],
        },
        readOnly: false,
      },
    ],
    model: { provider: primary.provider, id: primary.id, apiKey: "fake-primary-key" },
    fallbackModels,
    executeTool: vi.fn(async () => ({ ok: true })),
  } as unknown as AgentRunRequest;
}

function openAiRequest(fallbackModels: AgentRunRequest["model"][] = []): {
  model: Model<"openai-completions">;
  input: AgentRunRequest;
} {
  const model = { ...primary, provider: "openai", id: "gpt-test", name: "gpt-test" };
  providerState.models.set(
    `${model.provider}/${model.id}`,
    model as unknown as Record<string, unknown>,
  );
  const input = request(fallbackModels);
  input.model.provider = model.provider;
  input.model.id = model.id;
  return { model, input };
}

async function run(
  input: AgentRunRequest,
  events: AgentRuntimeEvent[] = [],
  runtime = new PiAgentRuntime(),
) {
  for await (const event of runtime.run(input, {
    operationId: "operation",
    traceId: "trace",
    spaceId: "space",
    userId: "user",
    signal: new AbortController().signal,
  })) {
    events.push(event);
  }
  return events;
}

beforeEach(() => {
  providerState.models.clear();
  providerState.credentialStores.length = 0;
  for (const candidate of [primary, backupA, backupB]) {
    providerState.models.set(
      `${candidate.provider}/${candidate.id}`,
      candidate as unknown as Record<string, unknown>,
    );
  }
  providerState.stream.mockReset();
  providerState.agentOptions = undefined;
  providerState.agent = undefined;
  vi.restoreAllMocks();
  providerState.delay.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("Pi runtime transient model retries", () => {
  it("regenerates a malformed function call without replaying a completed tool", async () => {
    const input = request();
    const call = {
      type: "toolCall" as const,
      id: "saved",
      name: "write_effect",
      arguments: { value: "once" },
    };
    const failure = {
      ...message(primary, [], "error", "Provider stopped with: MALFORMED_FUNCTION_CALL"),
      rawStopReason: "MALFORMED_FUNCTION_CALL",
    };
    providerState.stream
      .mockImplementationOnce(() => stream(primary, message(primary, [call], "toolUse")))
      .mockImplementationOnce(() => stream(primary, failure))
      .mockImplementation(() =>
        stream(primary, message(primary, [{ type: "text", text: "Done." }], "stop")),
      );

    const events = await run(input);
    expect(events.at(-1)).toEqual({ type: "done", text: "Done." });
    expect(input.executeTool).toHaveBeenCalledTimes(1);
    expect(providerState.stream).toHaveBeenCalledTimes(3);
    const contexts = providerState.stream.mock.calls.map(([, context]) => context.messages);
    expect(contexts[2]).toEqual(contexts[1]);
    expect(contexts[2]).toContainEqual(
      expect.objectContaining({ role: "toolResult", toolCallId: "saved" }),
    );
  });

  it("regenerates a malformed tool call reported only by the provider's message", async () => {
    const input = request();
    const call = {
      type: "toolCall" as const,
      id: "saved",
      name: "write_effect",
      arguments: { value: "once" },
    };
    const failure = message(
      primary,
      [],
      "error",
      "Model returned invalid JSON arguments for function: shell",
    );
    providerState.stream
      .mockImplementationOnce(() => stream(primary, message(primary, [call], "toolUse")))
      .mockImplementationOnce(() => stream(primary, failure))
      .mockImplementation(() =>
        stream(primary, message(primary, [{ type: "text", text: "Done." }], "stop")),
      );

    const events = await run(input);
    expect(events.at(-1)).toEqual({ type: "done", text: "Done." });
    expect(input.executeTool).toHaveBeenCalledTimes(1);
    expect(providerState.stream).toHaveBeenCalledTimes(3);
  });

  it("uses a larger backup after a native model rejects the context length", async () => {
    providerState.models.set(`${primary.provider}/${primary.id}`, {
      ...primary,
      contextWindow: 8_192,
    });
    const input = request([{ provider: backupB.provider, id: backupB.id, apiKey: "fake-key" }]);
    const details =
      '400: {"error":{"code":"context_length_exceeded","message":"The context length exceeds this model’s limit."}}';
    providerState.stream.mockImplementation((target) =>
      stream(
        target,
        target.provider === primary.provider
          ? message(target, [], "error", details)
          : message(target, [{ type: "text", text: "Ready" }], "stop"),
      ),
    );

    await expect(run(input)).resolves.toContainEqual(
      expect.objectContaining({ type: "done", text: "Ready" }),
    );
    expect(providerState.stream.mock.calls.map(([target]) => target.id)).toEqual([
      primary.id,
      backupB.id,
    ]);
  });

  it("caps output at the helper window before preparing its first call", async () => {
    providerState.models.set(`${primary.provider}/${primary.id}`, {
      ...primary,
      contextWindow: 1_000_000,
      maxTokens: 128_000,
    });
    const input = request();
    input.model.maxTokens = 128_000;
    input.contextBudgetTokens = 128_000;
    providerState.stream.mockImplementation((target) =>
      stream(target, message(target, [{ type: "text", text: "Ready" }], "stop")),
    );

    await expect(run(input)).resolves.toContainEqual(
      expect.objectContaining({ type: "done", text: "Ready" }),
    );
    expect(providerState.stream.mock.calls[0]![2].maxTokens).toBe(32_000);
  });

  it.each([
    ['{"error":{"code":"context_length_exceeded","message":"Limit exceeded."}}', "body only"],
    [
      '400: {"message":"Provider returned error","metadata":{"raw":"Upstream maximum context length exceeded"}}',
      "gateway metadata",
    ],
    [
      '400: {"error":{"message":"Provider returned error","metadata":{"raw":{"error":{"code":"context_length_exceeded"}}}}}',
      "structured gateway metadata",
    ],
    [
      '{"error":{"param":"max_completion_tokens","message":"max_completion_tokens must be at most 512"}}',
      "output cap",
    ],
  ])("tries a backup for a size refusal identified by %s (%s)", async (details) => {
    const input = request([{ provider: backupB.provider, id: backupB.id, apiKey: "fake-key" }]);
    providerState.stream.mockImplementation((target, _context, options) => {
      if (target.provider !== primary.provider)
        return stream(target, message(target, [{ type: "text", text: "Ready" }], "stop"));
      const events = new AssistantMessageEventStream();
      void (async () => {
        await options.onResponse({ status: 400, headers: {} }, target);
        const failure = message(target, [], "error", details);
        events.push({ type: "error", reason: "error", error: failure });
        events.end(failure);
      })();
      return events;
    });

    await expect(run(input)).resolves.toContainEqual(
      expect.objectContaining({ type: "done", text: "Ready" }),
    );
    expect(providerState.stream.mock.calls.map(([target]) => target.id)).toEqual([
      primary.id,
      backupB.id,
    ]);
  });

  it.each([
    ["prompt is too long: 210344 tokens > 200000 maximum", "a plain size refusal"],
    ['{"error":{"status":413,"message":"Request rejected."}}', "a nested HTTP status"],
  ])("tries a backup for %s with %s and no HTTP status prefix", async (failure) => {
    const input = request([{ provider: backupB.provider, id: backupB.id, apiKey: "fake-key" }]);
    providerState.stream.mockImplementation((target) =>
      stream(
        target,
        target.id === primary.id
          ? message(target, [], "error", failure)
          : message(target, [{ type: "text", text: "Ready" }], "stop"),
      ),
    );

    await expect(run(input)).resolves.toContainEqual(
      expect.objectContaining({ type: "done", text: "Ready" }),
    );
  });

  it("compacts input before a retry that raises the resolved output limit", async () => {
    providerState.models.set(`${primary.provider}/${primary.id}`, {
      ...primary,
      maxTokens: 8_192,
    });
    const input = request();
    input.history = [{ role: "user", content: "Earlier evidence. ".repeat(4_700) }];
    providerState.stream.mockImplementation((target) =>
      stream(
        target,
        providerState.stream.mock.calls.length === 1
          ? message(target, [], "length")
          : message(target, [{ type: "text", text: "Ready" }], "stop"),
      ),
    );

    await run(input);
    const [, before, first] = providerState.stream.mock.calls[0]!;
    const [, after, retry] = providerState.stream.mock.calls[1]!;
    expect(first.maxTokens).toBe(4_096);
    expect(retry.maxTokens).toBe(8_192);
    expect(after.messages.length).toBeLessThan(before.messages.length);
    expect(estimateModelContextTokens(after) + retry.maxTokens).toBeLessThanOrEqual(
      primary.contextWindow,
    );
  });

  it("switches backups on a size refusal that also mentions malformed arguments", async () => {
    const input = request([{ provider: backupA.provider, id: backupA.id, apiKey: "fake-key" }]);
    providerState.stream.mockImplementation((target) =>
      stream(
        target,
        target.provider === primary.provider
          ? message(
              target,
              [],
              "error",
              "413: Model returned invalid JSON arguments for function: shell",
            )
          : message(target, [{ type: "text", text: "Ready" }], "stop"),
      ),
    );

    await expect(run(input)).resolves.toContainEqual(
      expect.objectContaining({ type: "done", text: "Ready" }),
    );
    expect(providerState.stream.mock.calls.map(([target]) => target.id)).toEqual([
      primary.id,
      backupA.id,
    ]);
  });

  it("retries a malformed tool call whose name mentions the context window once", async () => {
    const details = "400: Model returned invalid JSON arguments for function: context_window";
    providerState.stream.mockImplementation(() =>
      stream(primary, message(primary, [], "error", details)),
    );
    await expect(run(request())).rejects.toThrow(details);
    expect(providerState.stream).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["MALFORMED_FUNCTION_CALL", "", 2],
    ["MALFORMED_FUNCTION_CALL", "Already visible.", 1],
    ["SAFETY", "", 1],
  ] as const)("bounds recovery for %s with visible text %j", async (reason, text, attempts) => {
    const details = `Provider stopped with: ${reason}`;
    const failure = {
      ...message(primary, text ? [{ type: "text", text }] : [], "error", details),
      rawStopReason: reason,
    };
    providerState.stream.mockImplementation(() => stream(primary, failure));
    await expect(run(request())).rejects.toThrow(details);
    expect(providerState.stream).toHaveBeenCalledTimes(attempts);
  });

  it("recovers one empty idle stream after the header retry budget expires", async () => {
    vi.useFakeTimers();
    providerState.delay.mockImplementation(async (delay) => {
      vi.setSystemTime(Date.now() + delay);
    });
    providerState.stream
      .mockImplementationOnce(() => {
        vi.setSystemTime(Date.now() + MODEL_STREAM_IDLE_TIMEOUT_MS);
        return stream(primary, message(primary, [], "error", MODEL_STREAM_IDLE_TIMEOUT_MESSAGE));
      })
      .mockImplementation(() =>
        stream(primary, message(primary, [{ type: "text", text: "Recovered." }], "stop")),
      );
    expect(await run(request())).toContainEqual({ type: "text", text: "Recovered." });
    expect(providerState.stream).toHaveBeenCalledTimes(2);
    expect(providerState.delay.mock.calls.map(([delay]) => delay)).toEqual([2_000]);
    expect(providerState.stream.mock.calls[1]?.[2].timeoutMs).toBe(MODEL_STREAM_TIMEOUT_MS - 2_000);
  });

  it("caps idle recovery at one retry even when failures arrive before the idle bound", async () => {
    providerState.stream.mockImplementation(() =>
      stream(primary, message(primary, [], "error", MODEL_STREAM_IDLE_TIMEOUT_MESSAGE)),
    );
    await expect(run(request())).rejects.toThrow(MODEL_STREAM_IDLE_TIMEOUT_MESSAGE);
    expect(providerState.stream).toHaveBeenCalledTimes(2);
    expect(providerState.delay.mock.calls.map(([delay]) => delay)).toEqual([2_000]);
  });

  it("recovers idle after a completed tool without replaying the effect", async () => {
    vi.useFakeTimers();
    const input = request();
    providerState.stream
      .mockImplementationOnce(() =>
        stream(
          primary,
          message(
            primary,
            [
              {
                type: "toolCall",
                id: "effect-once",
                name: "write_effect",
                arguments: { value: "once" },
              },
            ],
            "toolUse",
          ),
        ),
      )
      .mockImplementationOnce(() => {
        vi.setSystemTime(Date.now() + MODEL_STREAM_IDLE_TIMEOUT_MS);
        return stream(primary, message(primary, [], "error", MODEL_STREAM_IDLE_TIMEOUT_MESSAGE));
      })
      .mockImplementation(() =>
        stream(primary, message(primary, [{ type: "text", text: "Complete." }], "stop")),
      );
    expect(await run(input)).toContainEqual({ type: "text", text: "Complete." });
    expect(input.executeTool).toHaveBeenCalledOnce();
    expect(providerState.stream).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(providerState.stream.mock.calls[2]?.[1].messages)).toContain(
      "effect-once",
    );
  });

  it("does not renew the idle recovery budget again for an ordinary timeout", async () => {
    vi.useFakeTimers();
    providerState.stream.mockImplementation((_target, _context, options) => {
      vi.setSystemTime(
        Date.now() +
          (providerState.stream.mock.calls.length === 1
            ? MODEL_STREAM_IDLE_TIMEOUT_MS
            : options.timeoutMs),
      );
      const error =
        providerState.stream.mock.calls.length === 1
          ? MODEL_STREAM_IDLE_TIMEOUT_MESSAGE
          : "Request timed out.";
      return stream(primary, message(primary, [], "error", error));
    });
    await expect(run(request())).rejects.toThrow(MODEL_STREAM_IDLE_TIMEOUT_MESSAGE);
    expect(providerState.stream).toHaveBeenCalledTimes(2);
    expect(providerState.delay).toHaveBeenCalledOnce();
  });

  it("skips the entire session log when a later answer could repeat a position", async () => {
    const input = request();
    input.tools[0]!.name = "get_current_location";
    const start = vi
      .spyOn(PiJsonlSessionRecorder.prototype, "start")
      .mockResolvedValue({ appendMessage: vi.fn() });
    providerState.stream.mockImplementation(() =>
      stream(primary, message(primary, [{ type: "text", text: "45.500" }], "stop")),
    );
    await run(input, [], new PiAgentRuntime({ sessionRoot: "fixture-sessions" }));
    expect(start).not.toHaveBeenCalled();
  });

  it("does not recover idle after partial text", async () => {
    const content: AssistantMessage["content"] = [{ type: "text", text: "partial" }];
    providerState.stream.mockImplementation(() =>
      stream(primary, message(primary, content, "error", MODEL_STREAM_IDLE_TIMEOUT_MESSAGE)),
    );
    await expect(run(request())).rejects.toThrow(MODEL_STREAM_IDLE_TIMEOUT_MESSAGE);
    expect(providerState.stream).toHaveBeenCalledOnce();
    expect(providerState.delay).not.toHaveBeenCalled();
  });

  it.each(["terminated"])(
    "recovers from two pre-output failures with %s and commits one assistant message",
    async (error) => {
      providerState.stream
        .mockImplementationOnce(() => stream(primary, message(primary, [], "error", error)))
        .mockImplementationOnce(() => stream(primary, message(primary, [], "error", error)))
        .mockImplementation(() =>
          stream(primary, message(primary, [{ type: "text", text: "Recovered." }], "stop")),
        );
      const appendMessage = vi.fn(async (_entry: AgentMessage) => undefined);
      vi.spyOn(PiJsonlSessionRecorder.prototype, "start").mockResolvedValue({ appendMessage });
      const events = await run(
        request(),
        [],
        new PiAgentRuntime({ sessionRoot: "fixture-sessions" }),
      );
      expect(providerState.stream).toHaveBeenCalledTimes(3);
      expect(providerState.stream.mock.calls.map(([target]) => target)).toEqual([
        expect.objectContaining({ provider: primary.provider, id: primary.id }),
        expect.objectContaining({ provider: primary.provider, id: primary.id }),
        expect.objectContaining({ provider: primary.provider, id: primary.id }),
      ]);
      expect(events.filter((event) => event.type === "text")).toEqual([
        { type: "text", text: "Recovered." },
      ]);
      expect(events.at(-1)).toEqual({ type: "done", text: "Recovered." });
      expect(appendMessage.mock.calls.filter(([entry]) => entry.role === "assistant")).toEqual([
        [
          expect.objectContaining({
            stopReason: "stop",
            content: [{ type: "text", text: "Recovered." }],
          }),
        ],
      ]);
      expect(providerState.delay.mock.calls.map(([delay]) => delay)).toEqual([2_000, 8_000]);
    },
  );

  it.each([
    "HTTP 403; servers are overloaded",
    "permission denied; terminated",
    "context_length_exceeded; 503 overloaded",
    "bad request; terminated",
  ])("does not retry or switch on %s", async (error) => {
    providerState.stream.mockImplementation(() =>
      stream(primary, message(primary, [], "error", error)),
    );
    await expect(
      run(request([{ provider: backupA.provider, id: backupA.id, apiKey: "backup-key" }])),
    ).rejects.toThrow(error);
    expect(providerState.stream).toHaveBeenCalledTimes(1);
    expect(providerState.delay).not.toHaveBeenCalled();
  });

  it("keeps a nested overload retryable after automatic retries run out", async () => {
    const failure = JSON.stringify({
      error: {
        code: 503,
        message: "This model is currently experiencing high demand. Please try again later.",
        status: "UNAVAILABLE",
      },
    });
    providerState.stream.mockImplementation(() =>
      stream(primary, message(primary, [], "error", failure)),
    );
    await expect(run(request())).rejects.toBeInstanceOf(TransientModelError);
    expect(providerState.stream).toHaveBeenCalledTimes(4);
  });

  it("exhausts three retries without a backup and preserves the first provider error", async () => {
    providerState.stream
      .mockImplementationOnce(() => stream(primary, message(primary, [], "error", "terminated")))
      .mockImplementation(() =>
        stream(primary, message(primary, [], "error", "HTTP 503 unavailable")),
      );
    await expect(run(request())).rejects.toThrow("terminated");
    expect(providerState.stream).toHaveBeenCalledTimes(4);
    expect(providerState.delay.mock.calls.map(([delay]) => delay)).toEqual([2_000, 8_000, 20_000]);
  });

  it.each(["Request timed out."])(
    "does not retry %s after the request budget is spent",
    async (error) => {
      vi.useFakeTimers();
      const pending = new AssistantMessageEventStream();
      providerState.stream.mockReturnValue(pending);
      const outcome = run(request()).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(MODEL_STREAM_TIMEOUT_MS);
      const failure = message(primary, [], "error", error);
      pending.push({ type: "error", reason: "error", error: failure });
      pending.end(failure);
      expect(await outcome).toEqual(expect.objectContaining({ message: error }));
      expect(providerState.stream).toHaveBeenCalledTimes(1);
      expect(providerState.delay).not.toHaveBeenCalled();
    },
  );

  it("retries within the configured request budget", async () => {
    vi.useFakeTimers();
    vi.stubEnv("MODEL_STREAM_TIMEOUT_MS", "240000");
    const pending = new AssistantMessageEventStream();
    providerState.stream
      .mockReturnValueOnce(pending)
      .mockImplementation(() =>
        stream(primary, message(primary, [{ type: "text", text: "Recovered." }], "stop")),
      );
    const outcome = run(request());
    await vi.advanceTimersByTimeAsync(MODEL_STREAM_TIMEOUT_MS);
    const failure = message(primary, [], "error", "Request timed out.");
    pending.push({ type: "error", reason: "error", error: failure });
    pending.end(failure);
    expect(await outcome).toContainEqual({ type: "text", text: "Recovered." });
    expect(providerState.stream.mock.calls[1]?.[2].timeoutMs).toBe(
      240_000 - MODEL_STREAM_TIMEOUT_MS,
    );
  });

  it("bounds repeated early timeouts by elapsed request budget", async () => {
    vi.useFakeTimers();
    const { abortableDelay } = await vi.importActual<typeof Core>("@rakazo/core");
    providerState.delay.mockImplementation(abortableDelay);
    providerState.stream.mockImplementation((_target, _context, options) => {
      const pending = new AssistantMessageEventStream();
      setTimeout(
        () => {
          const failure = message(primary, [], "error", "Request timed out.");
          pending.push({ type: "error", reason: "error", error: failure });
          pending.end(failure);
        },
        Math.min(MODEL_STREAM_TIMEOUT_MS / 2, options.timeoutMs),
      );
      return pending;
    });
    const outcome = run(request()).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(MODEL_STREAM_TIMEOUT_MS);
    expect(providerState.stream.mock.calls.map(([, , options]) => options.timeoutMs)).toEqual([
      MODEL_STREAM_TIMEOUT_MS,
      MODEL_STREAM_TIMEOUT_MS / 2 - 2_000,
    ]);
    expect(await outcome).toEqual(expect.objectContaining({ message: "Request timed out." }));
    expect(providerState.stream).toHaveBeenCalledTimes(2);
    expect(providerState.delay.mock.calls.map(([delay]) => delay)).toEqual([2_000]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not back off when the delay would consume the remaining budget", async () => {
    vi.useFakeTimers();
    const { abortableDelay } = await vi.importActual<typeof Core>("@rakazo/core");
    providerState.delay.mockImplementation(abortableDelay);
    providerState.stream.mockImplementation(() => {
      const pending = new AssistantMessageEventStream();
      setTimeout(() => {
        const failure = message(primary, [], "error", "Request timed out.");
        pending.push({ type: "error", reason: "error", error: failure });
        pending.end(failure);
      }, 30_000);
      return pending;
    });
    const outcome = run(request()).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(100_000);
    expect(providerState.stream).toHaveBeenCalledTimes(3);
    expect(providerState.delay.mock.calls.map(([delay]) => delay)).toEqual([2_000, 8_000]);
    expect(await outcome).toEqual(expect.objectContaining({ message: "Request timed out." }));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rechecks the budget when backoff wakes after the deadline", async () => {
    vi.useFakeTimers();
    providerState.delay.mockImplementation(async () => {
      vi.setSystemTime(Date.now() + MODEL_STREAM_TIMEOUT_MS);
    });
    providerState.stream.mockImplementation(() =>
      stream(primary, message(primary, [], "error", "Connection error.")),
    );
    await expect(run(request())).rejects.toThrow("Connection error.");
    expect(providerState.stream).toHaveBeenCalledOnce();
    expect(providerState.delay).toHaveBeenCalledOnce();
  });

  it("surfaces a non-retryable error encountered after a transient failure", async () => {
    providerState.stream
      .mockImplementationOnce(() => stream(primary, message(primary, [], "error", "terminated")))
      .mockImplementation(() => stream(primary, message(primary, [], "error", "invalid api key")));
    await expect(run(request())).rejects.toThrow("invalid api key");
    expect(providerState.stream).toHaveBeenCalledTimes(2);
    expect(providerState.delay.mock.calls.map(([delay]) => delay)).toEqual([2_000]);
  });

  it.each(["terminated", MODEL_STREAM_IDLE_TIMEOUT_MESSAGE])(
    "redoes a call that failed with %s mid tool call, before any text",
    async (error) => {
      const partialCall = {
        type: "toolCall" as const,
        id: "dropped-call",
        name: "write_effect",
        arguments: { value: "half" },
      };
      const failure = message(primary, [partialCall], "error", error);
      const started = { ...failure, content: [], stopReason: "stop" as const };
      providerState.stream
        .mockImplementationOnce(() => {
          const result = new AssistantMessageEventStream();
          result.push({ type: "start", partial: started });
          result.push({ type: "thinking_start", contentIndex: 0, partial: started });
          result.push({ type: "toolcall_start", contentIndex: 1, partial: failure });
          result.push({
            type: "toolcall_delta",
            contentIndex: 1,
            delta: '{"value":"ha',
            partial: failure,
          });
          result.push({ type: "error", reason: "error", error: failure });
          result.end(failure);
          return result;
        })
        .mockImplementationOnce((target: Model<"openai-completions">) =>
          stream(
            target,
            message(
              target,
              [
                {
                  type: "toolCall",
                  id: "whole-call",
                  name: "write_effect",
                  arguments: { value: "whole" },
                },
              ],
              "toolUse",
            ),
          ),
        )
        .mockImplementation((target: Model<"openai-completions">) =>
          stream(target, message(target, [{ type: "text", text: "Done." }], "stop")),
        );
      const appendMessage = vi.fn(async (_entry: AgentMessage) => undefined);
      vi.spyOn(PiJsonlSessionRecorder.prototype, "start").mockResolvedValue({ appendMessage });
      const input = request([{ provider: backupA.provider, id: backupA.id, apiKey: "backup-key" }]);

      const events = await run(input, [], new PiAgentRuntime({ sessionRoot: "fixture-sessions" }));

      expect(providerState.stream).toHaveBeenCalledTimes(3);
      expect(vi.mocked(input.executeTool!).mock.calls.map(([, args]) => args)).toEqual([
        { value: "whole" },
      ]);
      expect(events.at(-1)).toEqual({ type: "done", text: "Done." });
      // The dropped call leaves nothing behind: no assistant message and no tool activity.
      const assistantEntries = appendMessage.mock.calls
        .map(([entry]) => entry)
        .filter((entry) => entry.role === "assistant");
      expect(assistantEntries).toHaveLength(2);
      expect(JSON.stringify(assistantEntries)).not.toContain("dropped-call");
      expect(
        events.filter((event) => event.type === "progress" && event.text && event.activity),
      ).toMatchObject([{ modelRetry: true }, { activity: true }]);
    },
  );

  it("keeps a failure mid tool call terminal once reply text was shown", async () => {
    const failure = message(
      primary,
      [
        { type: "text", text: "Saving it now." },
        { type: "toolCall", id: "dropped-call", name: "write_effect", arguments: {} },
      ],
      "error",
      "terminated",
    );
    providerState.stream.mockImplementation(() => {
      const result = new AssistantMessageEventStream();
      const started = { ...failure, content: [], stopReason: "stop" as const };
      result.push({ type: "start", partial: started });
      result.push({
        type: "text_delta",
        contentIndex: 0,
        delta: "Saving it now.",
        partial: failure,
      });
      result.push({ type: "toolcall_start", contentIndex: 1, partial: failure });
      result.push({ type: "error", reason: "error", error: failure });
      result.end(failure);
      return result;
    });
    const input = request([{ provider: backupA.provider, id: backupA.id, apiKey: "backup-key" }]);

    await expect(run(input)).rejects.toThrow("terminated");

    expect(providerState.stream).toHaveBeenCalledOnce();
    expect(providerState.delay).not.toHaveBeenCalled();
    expect(input.executeTool).not.toHaveBeenCalled();
  });

  it("clears the retry status before the recovered reply streams", async () => {
    providerState.stream
      .mockImplementationOnce(() =>
        stream(primary, message(primary, [], "error", "503 unavailable")),
      )
      .mockImplementation(() =>
        stream(primary, message(primary, [{ type: "text", text: "Done." }], "stop")),
      );
    const events = await run(request());
    expect(events.filter((event) => event.type === "progress" || event.type === "text")).toEqual([
      { type: "progress", activity: true, modelRetry: true, text: expect.any(String) },
      { type: "progress", activity: true, modelRetry: true, text: "" },
      { type: "text", text: "Done." },
    ]);
  });

  it("waits for each bounded backoff before retrying", async () => {
    vi.useFakeTimers();
    const { abortableDelay } = await vi.importActual<typeof Core>("@rakazo/core");
    providerState.delay.mockImplementation(abortableDelay);
    providerState.stream.mockImplementation(() =>
      stream(primary, message(primary, [], "error", "429 rate limit")),
    );
    const events: AgentRuntimeEvent[] = [];
    const outcome = run(request(), events).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(providerState.stream).toHaveBeenCalledTimes(1);
    for (const [index, delay] of [2_000, 8_000, 20_000].entries()) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(providerState.stream).toHaveBeenCalledTimes(index + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(providerState.stream).toHaveBeenCalledTimes(index + 2);
    }
    expect(await outcome).toEqual(expect.objectContaining({ message: "429 rate limit" }));
    expect(events.filter((event) => event.type === "progress")).toEqual([
      { type: "progress", activity: true, modelRetry: true, text: expect.any(String) },
      { type: "progress", activity: true, modelRetry: true, text: "" },
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { source: "run", error: "429 rate limit" },
    { source: "turn", error: "429 rate limit" },
    { source: "run", error: MODEL_STREAM_IDLE_TIMEOUT_MESSAGE },
    { source: "turn", error: MODEL_STREAM_IDLE_TIMEOUT_MESSAGE },
  ])(
    "stops promptly when the $source signal aborts during $error backoff",
    async ({ source, error }) => {
      vi.useFakeTimers();
      const { abortableDelay } = await vi.importActual<typeof Core>("@rakazo/core");
      providerState.delay.mockImplementation(abortableDelay);
      providerState.stream.mockImplementation(() =>
        stream(primary, message(primary, [], "error", error)),
      );
      const controller = new AbortController();
      const input = request();
      const events: AgentRuntimeEvent[] = [];
      const consume = async () => {
        for await (const event of new PiAgentRuntime().run(input, { signal: controller.signal })) {
          events.push(event);
        }
        return undefined;
      };
      const outcome = consume().catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);
      expect(providerState.delay).toHaveBeenCalled();
      const attempts = providerState.stream.mock.calls.length;
      if (source === "run") controller.abort();
      else providerState.agent?.abort();
      await vi.advanceTimersByTimeAsync(0);
      expect(await outcome).toEqual(
        expect.objectContaining({ message: expect.stringMatching(/abort|stop/i) }),
      );
      expect(events.some((event) => event.type === "done")).toBe(false);
      expect(providerState.stream).toHaveBeenCalledTimes(attempts);
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});

describe("Pi runtime ordered model fallback", () => {
  it.each(["absent", "empty"])(
    "passes the original stream options and terminal content through with %s backups",
    async (backups) => {
      const initialStream = new AssistantMessageEventStream();
      providerState.stream.mockReturnValue(initialStream);
      const input = request();
      if (backups === "absent") delete input.fallbackModels;
      const initialRun = run(input);
      await vi.waitFor(() => expect(providerState.stream).toHaveBeenCalledOnce());
      const agentOptions = providerState.agentOptions;
      if (!agentOptions) throw new Error("Agent was not created");
      expect(await agentOptions.getApiKey?.(primary.provider)).toBe("fake-primary-key");

      const upstream = new AssistantMessageEventStream();
      providerState.stream.mockReturnValue(upstream);
      const signal = new AbortController().signal;
      const options = {
        apiKey: "caller-key",
        reasoning: "high" as const,
        maxTokens: 123,
        timeoutMs: 456,
        maxRetries: 2,
        headers: { "x-fixture": "unchanged" },
        signal,
      };
      const response = await agentOptions.streamFn(
        primary,
        { messages: [] } as unknown as TranscriptContext,
        options,
      );
      const iterator = response[Symbol.asyncIterator]();
      const first = iterator.next();
      const failure = message(
        primary,
        [{ type: "text", text: "partial result" }],
        "error",
        "503 overloaded",
      );
      const start = { type: "start" as const, partial: { ...failure, content: [] } };
      upstream.push(start);
      let started = false;
      void first.then(() => {
        started = true;
      });
      await flush();
      expect(started).toBe(false);
      expect(providerState.stream.mock.lastCall?.[2]).toMatchObject(options);
      upstream.push({ type: "error", reason: "error", error: failure });
      upstream.end(failure);
      expect((await first).value).toBe(start);
      expect((await iterator.next()).value).toEqual({
        type: "error",
        reason: "error",
        error: failure,
      });
      expect(await response.result()).toBe(failure);
      const initialMessage = message(primary, [{ type: "text", text: "healthy" }], "stop");
      initialStream.push({ type: "done", reason: "stop", message: initialMessage });
      initialStream.end(initialMessage);
      await initialRun;
    },
  );

  it("preserves OAuth getApiKey behavior with no backup list", async () => {
    const input = request();
    delete input.fallbackModels;
    delete input.model.apiKey;
    input.model.oauth = {
      credential: {
        type: "oauth",
        access: "fake-user-access",
        refresh: "fake-user-refresh",
        expires: Date.now() + 60_000,
      },
    };
    providerState.stream.mockImplementation((target: Model<"openai-completions">) =>
      stream(target, message(target, [{ type: "text", text: "answer" }], "stop")),
    );
    await run(input);
    expect(await providerState.agentOptions?.getApiKey?.(primary.provider)).toBeUndefined();
    expect(providerState.stream.mock.lastCall?.[2]).toMatchObject({ apiKey: undefined });
  });

  it("skips a backup with no user credential even when a process key is set", async () => {
    const unconnected = model("openrouter", "unconnected", 16_384);
    providerState.models.set(
      `${unconnected.provider}/${unconnected.id}`,
      unconnected as unknown as Record<string, unknown>,
    );
    vi.stubEnv("OPENROUTER_API_KEY", "fake-process-key");
    try {
      providerState.stream.mockImplementation((target: Model<"openai-completions">) =>
        target.provider === primary.provider
          ? stream(target, message(target, [], "error", "429 rate limit"))
          : stream(target, message(target, [{ type: "text", text: "backup" }], "stop")),
      );
      await run(
        request([
          { provider: unconnected.provider, id: unconnected.id },
          { provider: backupB.provider, id: backupB.id, apiKey: "fake-user-backup-key" },
        ]),
      );
      expect(
        providerState.stream.mock.calls.map(
          ([target]) => (target as Model<"openai-completions">).provider,
        ),
      ).toEqual([primary.provider, backupB.provider]);
      expect(providerState.stream.mock.lastCall?.[2]).toMatchObject({
        apiKey: "fake-user-backup-key",
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([false, true])(
    "bills configured model ids with switched=%s despite provider response ids",
    async (switched) => {
      const beforeCall = vi.fn<ModelCallObserver["beforeCall"]>(async () => "reservation");
      const afterCall = vi.fn<ModelCallObserver["afterCall"]>(async () => undefined);
      const onUsage = vi.fn<NonNullable<AgentRunRequest["onUsage"]>>(async () => undefined);
      const input = request(
        switched ? [{ provider: backupA.provider, id: backupA.id, apiKey: "backup-key" }] : [],
      );
      input.onUsage = onUsage;
      providerState.stream.mockImplementation((target: Model<"openai-completions">) => {
        const failure = switched && target.provider === primary.provider;
        const result = message(
          target,
          failure ? [] : [{ type: "text", text: "answer" }],
          failure ? "error" : "stop",
          failure ? "429 rate limit" : undefined,
        );
        result.provider = "reported-provider";
        result.model = "reported-model";
        result.responseModel = "reported-model-2026-10-08";
        return stream(target, result);
      });
      const events = await run(
        input,
        [],
        new PiAgentRuntime({ modelCallObserver: { beforeCall, afterCall } }),
      );
      const targets = switched ? [primary, backupA] : [primary];
      expect(beforeCall.mock.calls.map(([call]) => call)).toEqual(
        targets.map((target) =>
          expect.objectContaining({ provider: target.provider, modelId: target.id }),
        ),
      );
      expect(onUsage.mock.calls.map(([event]) => event)).toEqual(
        targets.map((target) =>
          expect.objectContaining({
            provider: target.provider,
            model: target.id,
            inputTokens: 4,
            outputTokens: 2,
          }),
        ),
      );
      expect(afterCall).toHaveBeenCalledTimes(targets.length);
      expect(events.filter((event) => event.type === "usage")).toEqual(
        targets.map((target) =>
          expect.objectContaining({ provider: target.provider, model: target.id, accounted: true }),
        ),
      );
    },
  );

  it.each(["reservation", "accounting"])(
    "does not fail over on a local %s timeout",
    async (phase) => {
      const input = request([{ provider: backupA.provider, id: backupA.id, apiKey: "backup-key" }]);
      const localError = new Error("503 local billing timeout");
      const beforeCall = vi.fn<ModelCallObserver["beforeCall"]>(async () => {
        if (phase === "reservation") throw localError;
        return "reservation";
      });
      if (phase === "accounting")
        input.onUsage = async () => {
          throw localError;
        };
      providerState.stream.mockImplementation((target: Model<"openai-completions">) =>
        stream(target, message(target, [], "error", "429 provider rate limit")),
      );
      await expect(
        run(
          input,
          [],
          new PiAgentRuntime({
            modelCallObserver: { beforeCall, afterCall: async () => undefined },
          }),
        ),
      ).rejects.toThrow(/local billing timeout/);
      expect(providerState.stream).toHaveBeenCalledTimes(phase === "reservation" ? 0 : 1);
      expect(beforeCall).toHaveBeenCalledTimes(1);
    },
  );

  it("advances after a provider stream throws before output", async () => {
    providerState.stream.mockImplementation((target: Model<"openai-completions">) => {
      if (target.provider === primary.provider) throw new Error("503 provider unavailable");
      return stream(target, message(target, [{ type: "text", text: "backup answer" }], "stop"));
    });
    const events = await run(
      request([{ provider: backupA.provider, id: backupA.id, apiKey: "backup-key" }]),
    );
    expect(events).toContainEqual({ type: "text", text: "backup answer" });
    expect(providerState.stream).toHaveBeenCalledTimes(2);
  });

  it("completes on the backup when the primary throws a Kimi 403 usage-limit error", async () => {
    const kimiUsageLimit =
      '403 {"error":{"type":"permission_error","message":"You\'ve reached your 5-hour usage limit. Your quota will reset when the current 5-hour window ends. To continue now, purchase extra usage or upgrade your plan: https://www.kimi.com/membership/subscription?tab=quota"},"type":"error"}';
    providerState.stream.mockImplementation((target: Model<"openai-completions">) => {
      if (target.provider === primary.provider) throw new Error(kimiUsageLimit);
      return stream(target, message(target, [{ type: "text", text: "backup answer" }], "stop"));
    });
    const events = await run(
      request([{ provider: backupA.provider, id: backupA.id, apiKey: "backup-key" }]),
    );
    expect(events).toContainEqual({ type: "text", text: "backup answer" });
    expect(events.at(-1)).toEqual({ type: "done", text: "backup answer" });
    expect(providerState.stream).toHaveBeenCalledTimes(2);
  });

  describe("openai-credits-exhausted-stream-fails-over", () => {
    const noCredits = [
      "You have no credits remaining. Add credits to continue using the API at",
      "https://example.test/credits.",
    ].join(" ");
    const backup = [{ provider: backupA.provider, id: backupA.id, apiKey: "backup-key" }];
    const http429 = `OpenAI API error (429): ${JSON.stringify({
      message: noCredits,
      type: "insufficient_quota",
      param: null,
      code: "credit_balance_exhausted",
    })}`;

    it.each([["HTTP 429 credit_balance_exhausted", http429]])("%s", async (_label, error) => {
      const { model: openai, input } = openAiRequest(backup);
      providerState.stream.mockImplementation((target: Model<"openai-completions">) =>
        target.provider === openai.provider
          ? stream(target, message(target, [], "error", error))
          : stream(target, message(target, [{ type: "text", text: "backup answer" }], "stop")),
      );
      const events = await run(input);
      expect(events.at(-1)).toEqual({ type: "done", text: "backup answer" });
      expect(
        providerState.stream.mock.calls.map(([target]) => [target.provider, target.id]),
      ).toEqual([
        [openai.provider, openai.id],
        [backupA.provider, backupA.id],
      ]);
      expect(providerState.delay).not.toHaveBeenCalled();
    });

    it("does not switch on a 400 invalid request before output", async () => {
      const error = "400 invalid_request_error: Messages must not be empty.";
      const { model: openai, input } = openAiRequest(backup);
      providerState.stream.mockImplementation((target: Model<"openai-completions">) =>
        stream(target, message(target, [], "error", error)),
      );
      await expect(run(input)).rejects.toThrow(error);
      expect(providerState.stream.mock.calls.map(([target]) => target.provider)).toEqual([
        openai.provider,
      ]);
      expect(providerState.delay).not.toHaveBeenCalled();
    });

    it.each([["bare statusless no-credits message", noCredits]])(
      "does not retry %s without a backup",
      async (_label, error) => {
        const { input } = openAiRequest();
        providerState.stream.mockImplementation((target: Model<"openai-completions">) =>
          stream(target, message(target, [], "error", error)),
        );
        await expect(run(input)).rejects.toThrow(error);
        expect(providerState.stream).toHaveBeenCalledOnce();
        expect(providerState.delay).not.toHaveBeenCalled();
      },
    );
  });

  it.each([
    [
      "400 insufficient credits",
      '400 {"type":"error","error":{"type":"invalid_request_error","message":"You have insufficient credits to make this request. Please purchase more credits to continue using the service."}}',
    ],
    ["403 quota exceeded", "403 Quota exceeded for this account."],
  ])("moves to the configured backup on an exhausted account: %s", async (_label, error) => {
    providerState.stream.mockImplementation((target: Model<"openai-completions">) =>
      target.provider === primary.provider
        ? stream(target, message(target, [], "error", error))
        : stream(target, message(target, [{ type: "text", text: "backup answer" }], "stop")),
    );
    const events = await run(
      request([{ provider: backupA.provider, id: backupA.id, apiKey: "backup-key" }]),
    );
    expect(events.at(-1)).toEqual({ type: "done", text: "backup answer" });
    expect(providerState.stream).toHaveBeenCalledTimes(2);
    expect(providerState.delay).not.toHaveBeenCalled();
  });

  it.each([
    '401 {"type":"error","error":{"type":"authentication_error","message":"OAuth access token has been revoked."}}',
    "401 You have insufficient credits to make this request.",
  ])(
    "moves to the configured backup without a retry on a rejected credential: %s",
    async (error) => {
      providerState.stream.mockImplementation((target: Model<"openai-completions">) =>
        target.provider === primary.provider
          ? stream(target, message(target, [], "error", error))
          : stream(target, message(target, [{ type: "text", text: "backup answer" }], "stop")),
      );
      const events = await run(
        request([{ provider: backupA.provider, id: backupA.id, apiKey: "backup-key" }]),
      );
      expect(events.at(-1)).toEqual({ type: "done", text: "backup answer" });
      expect(providerState.stream.mock.calls.map(([target]) => target.provider)).toEqual([
        primary.provider,
        backupA.provider,
      ]);
      expect(providerState.delay).not.toHaveBeenCalled();
    },
  );

  it("fails on a rejected credential without retrying when no backup is configured", async () => {
    const error = "401 OAuth access token has been revoked.";
    providerState.stream.mockImplementation((target: Model<"openai-completions">) =>
      stream(target, message(target, [], "error", error)),
    );
    await expect(run(request())).rejects.toThrow(error);
    expect(providerState.stream).toHaveBeenCalledTimes(1);
    expect(providerState.delay).not.toHaveBeenCalled();
  });

  it("refreshes a non-expired OAuth token once on 401 and retries the request", async () => {
    const refresh = vi.fn(async (held, _refresh, opts?: { rejectedAccessToken?: string }) => ({
      ...held,
      access: `fresh-after-${opts?.rejectedAccessToken ?? "none"}`,
      refresh: "next-refresh",
    }));
    const input = request();
    delete input.fallbackModels;
    delete input.model.apiKey;
    input.model.oauth = {
      credential: {
        type: "oauth",
        access: "revoked-before-exp",
        refresh: "valid-refresh",
        expires: Date.now() + 24 * 60 * 60_000,
      },
      refresh,
    };
    let attempt = 0;
    providerState.stream.mockImplementation(
      (
        target: Model<"openai-completions">,
        _ctx: unknown,
        options?: {
          onResponse?: (
            response: { status: number; headers: Record<string, string> },
            model: Model<"openai-completions">,
          ) => void;
        },
      ) => {
        attempt += 1;
        if (attempt === 1) {
          options?.onResponse?.({ status: 401, headers: {} }, target);
          return stream(
            target,
            message(
              target,
              [],
              "error",
              "Your authentication token has expired. Please try refreshing it.",
            ),
          );
        }
        return stream(
          target,
          message(target, [{ type: "text", text: "recovered answer" }], "stop"),
        );
      },
    );

    const events = await run(input);
    expect(events.at(-1)).toEqual({ type: "done", text: "recovered answer" });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh.mock.calls[0]?.[2]).toEqual({ rejectedAccessToken: "revoked-before-exp" });
    expect(providerState.stream).toHaveBeenCalledTimes(2);
    expect(providerState.delay).not.toHaveBeenCalled();
  });

  it("does not loop when the refreshed OAuth token is also rejected with 401", async () => {
    const refresh = vi.fn(async (held) => ({
      ...held,
      access: "still-rejected-access",
      refresh: "next-refresh",
    }));
    const input = request();
    delete input.fallbackModels;
    delete input.model.apiKey;
    input.model.oauth = {
      credential: {
        type: "oauth",
        access: "revoked-before-exp",
        refresh: "valid-refresh",
        expires: Date.now() + 24 * 60 * 60_000,
      },
      refresh,
    };
    const error = "Your authentication token has expired. Please try refreshing it.";
    providerState.stream.mockImplementation(
      (
        target: Model<"openai-completions">,
        _ctx: unknown,
        options?: {
          onResponse?: (
            response: { status: number; headers: Record<string, string> },
            model: Model<"openai-completions">,
          ) => void;
        },
      ) => {
        options?.onResponse?.({ status: 401, headers: {} }, target);
        return stream(target, message(target, [], "error", error));
      },
    );

    await expect(run(input)).rejects.toThrow(error);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(providerState.stream).toHaveBeenCalledTimes(2);
  });

  it("surfaces reconnect-required when refreshing a rejected OAuth token retires the credential", async () => {
    const { OAUTH_RECONNECT_REQUIRED_ERROR, RetiredModelCredentialError } = await import(
      "./models/pi-oauth.js"
    );
    const refresh = vi.fn(async () => {
      throw new RetiredModelCredentialError(OAUTH_RECONNECT_REQUIRED_ERROR);
    });
    const input = request();
    delete input.fallbackModels;
    delete input.model.apiKey;
    input.model.oauth = {
      credential: {
        type: "oauth",
        access: "revoked-before-exp",
        refresh: "dead-refresh",
        expires: Date.now() + 24 * 60 * 60_000,
      },
      refresh,
    };
    providerState.stream.mockImplementation(
      (
        target: Model<"openai-completions">,
        _ctx: unknown,
        options?: {
          onResponse?: (
            response: { status: number; headers: Record<string, string> },
            model: Model<"openai-completions">,
          ) => void;
        },
      ) => {
        options?.onResponse?.({ status: 401, headers: {} }, target);
        return stream(
          target,
          message(
            target,
            [],
            "error",
            "Your authentication token has expired. Please try refreshing it.",
          ),
        );
      },
    );

    await expect(run(input)).rejects.toThrow(OAUTH_RECONNECT_REQUIRED_ERROR);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(providerState.stream).toHaveBeenCalledTimes(1);
  });

  it.each(["400 invalid_request_error: Invalid parameter: credits must be a positive integer."])(
    "does not switch to the backup on a non-exhaustion 4xx: %s",
    async (error) => {
      providerState.stream.mockImplementation((target: Model<"openai-completions">) =>
        stream(target, message(target, [], "error", error)),
      );
      await expect(
        run(request([{ provider: backupA.provider, id: backupA.id, apiKey: "backup-key" }])),
      ).rejects.toThrow();
      expect(providerState.stream.mock.calls.map(([target]) => target.provider)).toEqual([
        primary.provider,
      ]);
    },
  );

  it("respects a provider reset later than the first backoff", async () => {
    vi.useFakeTimers();
    const reset = Date.now() + 15_000;
    const error = `429 {"message":"Rate limit exceeded","headers":{"X-RateLimit-Reset":"${reset}"}}`;
    providerState.stream
      .mockImplementationOnce(() => stream(primary, message(primary, [], "error", error)))
      .mockImplementation(() =>
        stream(primary, message(primary, [{ type: "text", text: "Recovered." }], "stop")),
      );
    await run(request());
    expect(providerState.delay.mock.calls.map(([delay]) => delay)).toEqual([15_000]);
  });

  it("retries a short usage window on the same model without a backup", async () => {
    providerState.stream
      .mockImplementationOnce(() =>
        stream(
          primary,
          message(
            primary,
            [],
            "error",
            "429 You have hit your usage limit for requests per minute; retry after 1 second.",
          ),
        ),
      )
      .mockImplementation(() =>
        stream(primary, message(primary, [{ type: "text", text: "Recovered." }], "stop")),
      );
    const events = await run(request());
    expect(providerState.stream).toHaveBeenCalledTimes(2);
    expect(providerState.stream.mock.calls.map(([target]) => target)).toEqual([
      expect.objectContaining({ provider: primary.provider, id: primary.id }),
      expect.objectContaining({ provider: primary.provider, id: primary.id }),
    ]);
    expect(providerState.delay).toHaveBeenCalled();
    expect(events.at(-1)).toEqual({ type: "done", text: "Recovered." });
  });

  it.each([
    '429 {"message":"Daily request limit exceeded","headers":{"Retry-After":"900"}}',
    "You have hit your ChatGPT usage limit (plus plan). Try again in ~158 min.",
    '403 {"error":{"type":"permission_error","message":"You\'ve reached your 5-hour usage limit."}}',
  ])(
    "does not retry the same model on an exhausted usage window without a backup: %s",
    async (error) => {
      providerState.stream.mockImplementation(() =>
        stream(primary, message(primary, [], "error", error)),
      );
      await expect(run(request())).rejects.toThrow(error);
      expect(providerState.stream).toHaveBeenCalledOnce();
      expect(providerState.delay).not.toHaveBeenCalled();
    },
  );

  it.each(
    ["openai-codex", "openrouter"].flatMap((provider) =>
      [true, false].map((backup) => ({ provider, backup })),
    ),
  )(
    "recovers after a $provider stream goes silent before output (backup=$backup)",
    async ({ provider, backup }) => {
      vi.useFakeTimers();
      try {
        const targetModel = {
          ...primary,
          provider,
          api: provider === "openai-codex" ? ("openai-codex-responses" as const) : primary.api,
        };
        providerState.models.set(`${targetModel.provider}/${targetModel.id}`, targetModel);
        let primaryCalls = 0;
        providerState.stream.mockImplementation(
          (
            target: Model<"openai-completions">,
            _ctx: unknown,
            options: {
              signal: AbortSignal;
              onResponse?: (response: Response, model: Model<"openai-completions">) => void;
            },
          ) => {
            if (target.provider !== targetModel.provider || primaryCalls++ > 0)
              return stream(target, message(target, [{ type: "text", text: "recovered" }], "stop"));
            const result = new AssistantMessageEventStream();
            options.onResponse?.(new Response(null, { status: 200 }), target);
            options.signal.addEventListener("abort", () => {
              const failure = message(target, [], "aborted", "aborted");
              result.push({ type: "error", reason: "aborted", error: failure });
              result.end(failure);
            });
            return result;
          },
        );
        const input = request(
          backup ? [{ provider: backupA.provider, id: backupA.id, apiKey: "backup-key" }] : [],
        );
        input.model.provider = targetModel.provider;
        const pending = run(input);
        await vi.advanceTimersByTimeAsync(MODEL_STREAM_IDLE_TIMEOUT_MS + 1);
        expect(providerState.stream).toHaveBeenCalledTimes(2);
        expect(providerState.delay.mock.calls.map(([delay]) => delay)).toEqual(
          backup ? [] : [2_000],
        );
        expect(await pending).toContainEqual({ type: "text", text: "recovered" });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("records streamed content when the provider iterator throws after output", async () => {
    const failure = message(
      primary,
      [{ type: "text", text: "keep this text" }],
      "error",
      "429 insufficient_quota",
    );
    providerState.stream.mockImplementation(() => {
      class ThrowingStream extends AssistantMessageEventStream {
        override async *[Symbol.asyncIterator]() {
          yield { type: "start" as const, partial: { ...failure, content: [] } };
          yield {
            type: "text_delta" as const,
            contentIndex: 0,
            delta: "keep this text",
            partial: failure,
          };
          throw new Error("429 insufficient_quota");
        }
      }
      return new ThrowingStream();
    });
    const appendMessage = vi.fn(async () => undefined);
    vi.spyOn(PiJsonlSessionRecorder.prototype, "start").mockResolvedValue({ appendMessage });
    const events: AgentRuntimeEvent[] = [];
    await expect(
      run(
        request([{ provider: backupA.provider, id: backupA.id, apiKey: "backup-key" }]),
        events,
        new PiAgentRuntime({ sessionRoot: "fixture-sessions" }),
      ),
    ).rejects.toThrow(/429 insufficient_quota/);
    expect(providerState.stream).toHaveBeenCalledTimes(1);
    expect(appendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ role: "assistant", content: failure.content }),
    );
    expect(
      events
        .filter((event) => event.type === "text")
        .map((event) => event.text)
        .join(""),
    ).toBe("keep this text");
  });

  it("keeps terminal-only partial text even when usage accounting fails", async () => {
    const failure = message(
      primary,
      [{ type: "text", text: "terminal answer" }],
      "error",
      "503 unavailable",
    );
    providerState.stream.mockImplementation(() => stream(primary, failure));
    const input = request([{ provider: backupA.provider, id: backupA.id, apiKey: "backup-key" }]);
    input.onUsage = async () => {
      throw new Error("local accounting timeout");
    };
    const appendMessage = vi.fn(async () => undefined);
    vi.spyOn(PiJsonlSessionRecorder.prototype, "start").mockResolvedValue({ appendMessage });
    const events: AgentRuntimeEvent[] = [];
    await expect(
      run(input, events, new PiAgentRuntime({ sessionRoot: "fixture-sessions" })),
    ).rejects.toThrow(/local accounting timeout/);
    expect(providerState.stream).toHaveBeenCalledTimes(1);
    expect(appendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ role: "assistant", content: failure.content }),
    );
    expect(events).toContainEqual({ type: "text", text: "terminal answer" });
  });

  it("continues after a long-retry 429 on a smaller backup without replaying a completed tool effect", async () => {
    const input = request([
      { provider: backupA.provider, id: backupA.id, apiKey: "fake-backup-a" },
    ]);
    const executeTool = vi.mocked(input.executeTool!);
    let primaryCalls = 0;
    let backupContext: { messages?: unknown[] } | undefined;
    providerState.stream.mockImplementation(
      (target: Model<"openai-completions">, context: { messages?: unknown[] }) => {
        if (target.provider === primary.provider) {
          primaryCalls += 1;
          if (primaryCalls === 1) {
            const call = {
              type: "toolCall" as const,
              id: "write-once",
              name: "write_effect",
              arguments: { value: "persist this once" },
            };
            return stream(target, message(target, [call], "toolUse"));
          }
          return stream(
            target,
            message(
              target,
              [],
              "error",
              "Server requested 3301s retry delay (max:60s). 429 rate_limit_error",
            ),
          );
        }
        backupContext = context;
        return stream(
          target,
          message(target, [{ type: "text", text: "Finished safely." }], "stop"),
        );
      },
    );

    const events = await run(input);

    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(primaryCalls).toBe(2);
    expect(
      providerState.stream.mock.calls.map(
        ([target]) => (target as Model<"openai-completions">).provider,
      ),
    ).toEqual([primary.provider, primary.provider, backupA.provider]);
    expect(JSON.stringify(backupContext?.messages)).toContain("write-once");
    expect(events).toContainEqual(
      expect.objectContaining({ type: "text", text: "Finished safely." }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({ type: "usage", provider: backupA.provider, model: backupA.id }),
    );
  });

  it("keeps the primary on a healthy response and leaves an empty chain unchanged", async () => {
    providerState.stream.mockImplementation((target: Model<"openai-completions">) =>
      stream(target, message(target, [{ type: "text", text: "Primary response." }], "stop")),
    );

    const events = await run(request());

    expect(providerState.stream).toHaveBeenCalledTimes(1);
    expect(providerState.stream.mock.calls[0]?.[0]).toMatchObject({ provider: primary.provider });
    expect(events).toContainEqual(
      expect.objectContaining({ type: "usage", provider: primary.provider, model: primary.id }),
    );
  });

  it("persists the selected model before streaming from the backup", async () => {
    const input = request([{ provider: backupA.provider, id: backupA.id, apiKey: "backup-key" }]);
    let modelChangePersisted = false;
    input.onModelChange = vi.fn(async () => {
      await Promise.resolve();
      modelChangePersisted = true;
    });
    providerState.stream.mockImplementation((target: Model<"openai-completions">) => {
      if (target.provider === primary.provider) {
        return stream(target, message(target, [], "error", "429 rate_limit_error"));
      }
      expect(modelChangePersisted).toBe(true);
      return stream(target, message(target, [{ type: "text", text: "backup response" }], "stop"));
    });

    const events = await run(input);

    expect(input.onModelChange).toHaveBeenCalledExactlyOnceWith(backupA.provider, backupA.id);
    expect(events.filter((event) => event.type === "progress")).toMatchObject([
      { modelRetry: true, text: expect.stringMatching(/.+/) },
      { modelRetry: true, text: "" },
    ]);
  });

  it("prunes new screenshots using the active backup image limit", async () => {
    const visionBackup = { ...backupA, input: ["text", "image"] };
    providerState.models.set(`${backupA.provider}/${backupA.id}`, visionBackup);
    const input = request([{ provider: backupA.provider, id: backupA.id }]);
    input.resolveFallbackModel = async () => ({
      provider: backupA.provider,
      id: backupA.id,
      apiKey: "test-key",
      maxImagesPerPrompt: 1,
    });
    input.tools = [
      {
        name: "computer_observe",
        description: "Read the screen",
        inputSchema: { type: "object", properties: {} },
        readOnly: true,
      },
    ];
    input.executeTool = vi.fn(async () =>
      internalAgentToolResult({
        kind: "agent_tool_result",
        content: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }],
        details: { frameId: "test-frame" },
      }),
    );
    let calls = 0;
    const counts: number[] = [];
    providerState.stream.mockImplementation(
      (target: Model<"openai-completions">, context: Context) => {
        if (target.provider === primary.provider)
          return stream(target, message(target, [], "error", "429 rate_limit_error"));
        counts.push(
          context.messages.reduce(
            (total, item) =>
              total +
              (typeof item.content === "string"
                ? 0
                : item.content.filter((part) => part.type === "image").length),
            0,
          ),
        );
        calls += 1;
        return calls <= 2
          ? stream(
              target,
              message(
                target,
                [
                  {
                    type: "toolCall",
                    id: `frame-${calls}`,
                    name: "computer_observe",
                    arguments: {},
                  },
                ],
                "toolUse",
              ),
            )
          : stream(target, message(target, [{ type: "text", text: "Done" }], "stop"));
      },
    );
    await run(input);
    expect(counts).toEqual([0, 1, 1]);
    expect(input.executeTool).toHaveBeenCalledTimes(2);
  });

  it("preserves terminal partial text while refusing unsafe failover", async () => {
    const failure = message(
      primary,
      [{ type: "text", text: "partial answer" }],
      "error",
      "429 rate_limit_error",
    );
    providerState.stream.mockImplementation(() => stream(primary, failure));
    const events: AgentRuntimeEvent[] = [];
    await expect(run(request(), events)).rejects.toThrow(/429 rate_limit_error/);
    expect(events).toContainEqual({ type: "text", text: "partial answer" });
    expect(providerState.stream).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    "records streamed output and terminal suffixes with emptyTerminal=%s",
    async (emptyTerminal) => {
      const targetMessage = message(
        primary,
        [{ type: "text", text: "partial plus terminal suffix" }],
        "error",
        "429 insufficient_quota",
      );
      providerState.stream.mockImplementation((target: Model<"openai-completions">) => {
        if (target.provider === primary.provider) {
          const result = new AssistantMessageEventStream();
          const partial = { ...targetMessage, content: [] };
          result.push({ type: "start", partial });
          result.push({ type: "text_start", contentIndex: 0, partial });
          result.push({
            type: "text_delta",
            contentIndex: 0,
            delta: "partial",
            partial: { ...targetMessage, content: [{ type: "text", text: "partial" }] },
          });
          const terminal = emptyTerminal ? { ...targetMessage, content: [] } : targetMessage;
          result.push({ type: "error", reason: "error", error: terminal });
          result.end(terminal);
          return result;
        }
        return stream(target, message(target, [{ type: "text", text: "must not run" }], "stop"));
      });

      const appendMessage = vi.fn(async () => undefined);
      vi.spyOn(PiJsonlSessionRecorder.prototype, "start").mockResolvedValue({ appendMessage });
      const events: AgentRuntimeEvent[] = [];
      await expect(
        run(
          request([{ provider: backupA.provider, id: backupA.id, apiKey: "fake-backup-a" }]),
          events,
          new PiAgentRuntime({ sessionRoot: "fixture-sessions" }),
        ),
      ).rejects.toThrow(/429 insufficient_quota/);

      expect(providerState.stream).toHaveBeenCalledTimes(1);
      expect(appendMessage).toHaveBeenCalledWith(
        expect.objectContaining(
          emptyTerminal
            ? { ...targetMessage, content: [{ type: "text", text: "partial" }] }
            : targetMessage,
        ),
      );
      expect(
        events
          .filter((event) => event.type === "text")
          .map((event) => event.text)
          .join(""),
      ).toBe(emptyTerminal ? "partial" : "partial plus terminal suffix");
    },
  );

  it("keeps terminal error text when nothing was streamed and does not switch", async () => {
    const failure = message(
      primary,
      [{ type: "text", text: "terminal partial" }],
      "error",
      "429 rate_limit_error",
    );
    providerState.stream.mockImplementation((target: Model<"openai-completions">) =>
      target.provider === primary.provider
        ? stream(target, failure)
        : stream(target, message(target, [{ type: "text", text: "must not run" }], "stop")),
    );
    const input = request([{ provider: backupA.provider, id: backupA.id, apiKey: "backup-key" }]);
    const events: Array<{ type: string; text?: string }> = [];
    const runtime = new PiAgentRuntime();
    const consume = async () => {
      for await (const event of runtime.run(input, {
        operationId: "operation",
        traceId: "trace",
        spaceId: "space",
        userId: "user",
        signal: new AbortController().signal,
      })) {
        events.push(event);
      }
    };

    await expect(consume()).rejects.toThrow(/429 rate_limit_error/);

    expect(providerState.stream).toHaveBeenCalledTimes(1);
    expect(events).toContainEqual(
      expect.objectContaining({ type: "text", text: "terminal partial" }),
    );
    expect(events).not.toContainEqual(
      expect.objectContaining({ type: "text", text: "must not run" }),
    );
  });

  it.each([
    ["tries the backup that can preserve unread tool text first", false],
    ["uses the shorter result if the backup that fits it whole fails", true],
  ])("%s", async (_description, wholeBackupFails) => {
    providerState.models.set(`${backupA.provider}/${backupA.id}`, {
      ...backupA,
      contextWindow: 3_072,
    });
    const input = request([
      { provider: backupA.provider, id: backupA.id, apiKey: "fake-key" },
      { provider: backupB.provider, id: backupB.id, apiKey: "fake-key" },
    ]);
    input.contextStrategy = "retrieval";
    const evidence = "Complete synthetic tool result. ".repeat(350);
    input.executeTool = vi.fn(async () =>
      internalAgentToolResult({
        kind: "agent_tool_result",
        content: [{ type: "text", text: evidence }],
        details: {},
      }),
    );
    const call = {
      type: "toolCall" as const,
      id: "read",
      name: "write_effect",
      arguments: { value: "read" },
    };
    providerState.stream
      .mockImplementationOnce(() => stream(primary, message(primary, [call], "toolUse")))
      .mockImplementationOnce(() =>
        stream(primary, message(primary, [], "error", "413 Request too large")),
      )
      .mockImplementation((target) =>
        stream(
          target,
          wholeBackupFails && target.id === backupB.id
            ? message(target, [], "error", "413 Request too large")
            : message(target, [{ type: "text", text: "Ready" }], "stop"),
        ),
      );

    await run(input);
    const backups = providerState.stream.mock.calls.slice(2);
    expect(backups.map(([target]) => target.id)).toEqual(
      wholeBackupFails ? [backupB.id, backupA.id] : [backupB.id],
    );
    const [, context] = backups[0]!;
    expect(context.messages).toContainEqual(
      expect.objectContaining({
        role: "toolResult",
        content: [{ type: "text", text: evidence }],
      }),
    );
  });

  it("resolves each backup only once when the same call needs shortened evidence", async () => {
    for (const backup of [backupA, backupB])
      providerState.models.set(`${backup.provider}/${backup.id}`, {
        ...backup,
        contextWindow: 3_072,
      });
    const input = request([
      { provider: backupA.provider, id: backupA.id },
      { provider: backupB.provider, id: backupB.id },
    ]);
    const resolve = vi.fn(async (provider, id) => ({ provider, id, apiKey: "fake-key" }));
    input.resolveFallbackModel = resolve;
    input.contextStrategy = "retrieval";
    input.executeTool = vi.fn(async () =>
      internalAgentToolResult({
        kind: "agent_tool_result",
        content: [{ type: "text", text: "Complete synthetic tool result. ".repeat(350) }],
        details: {},
      }),
    );
    const call = {
      type: "toolCall" as const,
      id: "read",
      name: "write_effect",
      arguments: { value: "read" },
    };
    providerState.stream
      .mockImplementationOnce(() => stream(primary, message(primary, [call], "toolUse")))
      .mockImplementation((target) =>
        stream(
          target,
          target.id === backupB.id
            ? message(target, [{ type: "text", text: "Ready" }], "stop")
            : message(target, [], "error", "413 Request too large"),
        ),
      );

    await run(input);
    expect(resolve.mock.calls.map(([, id]) => id)).toEqual([backupA.id, backupB.id]);
  });

  it("skips a backup that would discard images from an unread tool batch", async () => {
    const input = request([
      { provider: backupA.provider, id: backupA.id, apiKey: "fake-key", maxImagesPerPrompt: 1 },
      { provider: backupB.provider, id: backupB.id, apiKey: "fake-key", maxImagesPerPrompt: 2 },
    ]);
    const screenshot = { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" } as const;
    input.executeTool = vi.fn(async () =>
      internalAgentToolResult({
        kind: "agent_tool_result",
        content: [screenshot, screenshot],
        details: { frameId: "fixture-frame" },
      }),
    );
    const call = {
      type: "toolCall" as const,
      id: "capture",
      name: "write_effect",
      arguments: { value: "capture" },
    };
    providerState.stream
      .mockImplementationOnce(() => stream(primary, message(primary, [call], "toolUse")))
      .mockImplementationOnce(() =>
        stream(primary, message(primary, [], "error", "503 Service unavailable")),
      )
      .mockImplementation((target) =>
        stream(target, message(target, [{ type: "text", text: "Ready" }], "stop")),
      );

    await run(input);
    const [target, context] = providerState.stream.mock.calls[2]!;
    expect(target.id).toBe(backupB.id);
    expect(countContextImages(context)).toBe(2);
  });

  it("rechecks a backup after the primary has read a batch the backup could not fit", async () => {
    const input = request([
      { provider: backupA.provider, id: backupA.id, apiKey: "fake-key", maxImagesPerPrompt: 1 },
    ]);
    const screenshot = { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" } as const;
    input.executeTool = vi
      .fn()
      .mockResolvedValueOnce(
        internalAgentToolResult({
          kind: "agent_tool_result",
          content: [screenshot, screenshot],
          details: {},
        }),
      )
      .mockResolvedValue({ ok: true });
    const toolCall = (id: string) =>
      message(
        primary,
        [{ type: "toolCall", id, name: "write_effect", arguments: { value: id } }],
        "toolUse",
      );
    providerState.stream
      .mockImplementationOnce(() => stream(primary, toolCall("capture")))
      .mockImplementationOnce(() =>
        stream(primary, message(primary, [], "error", "503 Service unavailable")),
      )
      .mockImplementationOnce(() => stream(primary, toolCall("next")))
      .mockImplementationOnce(() =>
        stream(primary, message(primary, [], "error", "413 Request too large")),
      )
      .mockImplementation((target) =>
        stream(target, message(target, [{ type: "text", text: "Ready" }], "stop")),
      );

    await expect(run(input)).resolves.toContainEqual(
      expect.objectContaining({ type: "done", text: "Ready" }),
    );
    expect(providerState.stream.mock.calls.map(([target]) => target.id)).toEqual([
      primary.id,
      primary.id,
      primary.id,
      primary.id,
      backupA.id,
    ]);
  });

  it.each(["retrieval", "current"] as const)(
    "prunes screenshots for backups under %s",
    async (strategy) => {
      const input = request([
        { provider: backupA.provider, id: backupA.id, apiKey: "backup-key", maxImagesPerPrompt: 2 },
      ]);
      input.contextStrategy = strategy;
      input.tools = [
        {
          name: "computer_observe",
          description: "Observe the computer",
          inputSchema: { type: "object", properties: {} },
        },
      ];
      let shots = 0;
      input.executeTool = vi.fn(async () => {
        shots += 1;
        return internalAgentToolResult({
          kind: "agent_tool_result" as const,
          content: [
            { type: "image" as const, data: "iVBORw0KGgo=", mimeType: "image/png" as const },
          ],
          details: { frameId: `frame-${shots}` },
        });
      });
      let primaryCalls = 0;
      const backupImageCounts: number[] = [];
      providerState.stream.mockImplementation(
        (target: Model<"openai-completions">, context: { messages?: unknown[] }) => {
          if (target.provider === primary.provider) {
            primaryCalls += 1;
            if (primaryCalls > 3)
              return stream(target, message(target, [], "error", "429 rate_limit_error"));
            const call = {
              type: "toolCall" as const,
              id: `observe-${primaryCalls}`,
              name: "computer_observe",
              arguments: {},
            };
            return stream(target, message(target, [call], "toolUse"));
          }
          backupImageCounts.push(countContextImages(context));
          return stream(target, message(target, [{ type: "text", text: "backup answer" }], "stop"));
        },
      );

      const events = await run(input);

      expect(shots).toBe(3);
      expect(events.at(-1)).toEqual({ type: "done", text: "backup answer" });
      expect(backupImageCounts).toEqual([2]);
    },
  );

  it("prunes later screenshots with the active backup image limit", async () => {
    const input = request([
      {
        provider: backupA.provider,
        id: backupA.id,
        apiKey: "backup-key",
        maxImagesPerPrompt: 1,
      },
    ]);
    input.model = { ...input.model, maxImagesPerPrompt: 3 };
    input.tools = [
      {
        name: "computer_observe",
        description: "Observe the computer",
        inputSchema: { type: "object", properties: {} },
      },
    ];
    let shots = 0;
    input.executeTool = vi.fn(async () => {
      shots += 1;
      return internalAgentToolResult({
        kind: "agent_tool_result" as const,
        content: [
          { type: "text" as const, text: `frame ${shots}` },
          { type: "image" as const, data: "iVBORw0KGgo=", mimeType: "image/png" as const },
        ],
        details: { frameId: `frame-${shots}` },
      });
    });
    const backupImageCounts: number[] = [];
    let backupCalls = 0;
    providerState.stream.mockImplementation(
      (target: Model<"openai-completions">, context: { messages?: unknown[] }) => {
        if (target.provider === primary.provider) {
          return stream(target, message(target, [], "error", "429 rate_limit_error"));
        }
        backupCalls += 1;
        backupImageCounts.push(countContextImages(context));
        if (backupCalls <= 3) {
          const call = {
            type: "toolCall" as const,
            id: `observe-${backupCalls}`,
            name: "computer_observe",
            arguments: {},
          };
          return stream(target, message(target, [call], "toolUse"));
        }
        return stream(target, message(target, [{ type: "text", text: "done looking" }], "stop"));
      },
    );

    await run(input);

    expect(backupCalls).toBe(4);
    expect(backupImageCounts[0]).toBe(0);
    expect(backupImageCounts.at(-1)).toBe(1);
  });

  it("switches without running a tool call that a failed response holds but never streamed", async () => {
    const failure = message(
      primary,
      [
        {
          type: "toolCall",
          id: "terminal-call",
          name: "write_effect",
          arguments: { value: "must not execute" },
        },
      ],
      "error",
      "429 rate_limit_error",
    );
    providerState.stream.mockImplementation((target: Model<"openai-completions">) =>
      target.provider === primary.provider
        ? stream(target, failure)
        : stream(target, message(target, [{ type: "text", text: "from backup" }], "stop")),
    );
    const input = request([{ provider: backupA.provider, id: backupA.id, apiKey: "backup-key" }]);

    const events = await run(input);

    expect(
      providerState.stream.mock.calls.map(
        ([target]) => (target as Model<"openai-completions">).provider,
      ),
    ).toEqual([primary.provider, backupA.provider]);
    expect(input.executeTool).not.toHaveBeenCalled();
    expect(events.at(-1)).toEqual({ type: "done", text: "from backup" });
  });

  it("does not switch because a tool failed", async () => {
    const input = request([
      { provider: backupA.provider, id: backupA.id, apiKey: "fake-backup-a" },
    ]);
    input.executeTool = vi.fn(async () => {
      throw new Error("tool permission denied");
    });
    let primaryCalls = 0;
    providerState.stream.mockImplementation((target: Model<"openai-completions">) => {
      primaryCalls += 1;
      if (primaryCalls === 1) {
        const call = {
          type: "toolCall" as const,
          id: "failed-tool",
          name: "write_effect",
          arguments: { value: "denied" },
        };
        return stream(target, message(target, [call], "toolUse"));
      }
      return stream(
        target,
        message(target, [{ type: "text", text: "The tool was denied." }], "stop"),
      );
    });

    await run(input);

    expect(
      providerState.stream.mock.calls.map(
        ([target]) => (target as Model<"openai-completions">).provider,
      ),
    ).toEqual([primary.provider, primary.provider]);
  });

  it.each(["failed", "skipped", "mixed"] as const)(
    "reports %s backups only when the run fails after exhausting the chain",
    async (outcome) => {
      const input = request([
        { provider: backupA.provider, id: backupA.id, apiKey: "fake-backup-a" },
        { provider: backupB.provider, id: backupB.id, apiKey: "fake-backup-b" },
      ]);
      input.resolveFallbackModel = async (provider, id) => ({
        provider,
        id,
        apiKey:
          outcome === "skipped" || (outcome === "mixed" && provider === backupA.provider)
            ? undefined
            : "fake-backup-key",
      });
      providerState.stream.mockImplementation((target: Model<"openai-completions">) =>
        stream(target, message(target, [], "error", "429 quota exhausted")),
      );
      const error = await run(input).then(
        () => undefined,
        (error: Error) => error,
      );
      expect(error).toBeInstanceOf(Error);
      const diagnostic = JSON.parse(error!.message);
      expect(diagnostic).toMatchObject({
        modelFallbackVersion: 1,
        primaryError: "429 quota exhausted",
      });
      expect(diagnostic.backups.map((backup: { status: string }) => backup.status)).toEqual(
        outcome === "mixed" ? ["skipped", "failed"] : [outcome, outcome],
      );
      expect(normalizeRunError(error!.message).summary).not.toBe(
        normalizeRunError(diagnostic.primaryError).summary,
      );
      expect(providerState.stream).toHaveBeenCalledTimes(
        outcome === "skipped" ? 1 : outcome === "mixed" ? 2 : 3,
      );
    },
  );

  it("records why backups were skipped without exposing credential-resolution errors", async () => {
    providerState.models.set(`${primary.provider}/${primary.id}`, { ...primary, reasoning: true });
    providerState.models.set(`${backupA.provider}/${backupA.id}`, { ...backupA, reasoning: false });
    const input = request([
      { provider: backupA.provider, id: backupA.id, thinkingLevel: "low" },
      { provider: backupB.provider, id: backupB.id },
    ]);
    input.resolveFallbackModel = async (provider, id) => {
      if (provider === backupB.provider) throw new Error("fake-private-credential-diagnostic");
      return { provider, id, apiKey: "fake-backup-key", thinkingLevel: "low" };
    };
    providerState.stream.mockImplementation((target: Model<"openai-completions">) =>
      stream(target, message(target, [], "error", "429 quota exhausted")),
    );
    const error = await run(input).catch((error: Error) => error);
    expect((error as Error).message).not.toContain("fake-private-credential-diagnostic");
    expect(JSON.parse((error as Error).message).backups).toEqual([
      {
        provider: backupA.provider,
        modelId: backupA.id,
        status: "skipped",
        reason: "The backup model does not support the requested thinking level.",
      },
      {
        provider: backupB.provider,
        modelId: backupB.id,
        status: "skipped",
        reason: "The backup connection or request could not be prepared.",
      },
    ]);
    expect(providerState.stream).toHaveBeenCalledTimes(1);
  });

  it.each(["primary", "backup"] as const)(
    "does not reuse a recovered %s call's error on a later failed call",
    async (recovered) => {
      const input = request([{ provider: backupA.provider, id: backupA.id }]);
      input.resolveFallbackModel = async (provider, id) => ({
        provider,
        id,
        apiKey: recovered === "backup" ? "fake-backup-key" : undefined,
      });
      let calls = 0;
      providerState.stream.mockImplementation((target: Model<"openai-completions">) => {
        calls += 1;
        if (calls === 1)
          return stream(target, message(target, [], "error", "503 Service unavailable"));
        if (calls === 2)
          return stream(
            target,
            message(
              target,
              [
                {
                  type: "toolCall",
                  id: "recovered-tool",
                  name: "write_effect",
                  arguments: { value: "write once" },
                },
              ],
              "toolUse",
            ),
          );
        return stream(target, message(target, [], "error", "400 Invalid request"));
      });
      await expect(run(input)).rejects.toThrow(/^400 Invalid request$/);
      expect(calls).toBe(3);
      expect(input.executeTool).toHaveBeenCalledTimes(1);
    },
  );

  it("explains a backup skipped because user images exceed its limit", async () => {
    const input = request([{ provider: backupA.provider, id: backupA.id }]);
    input.resolveFallbackModel = async (provider, id) => ({
      provider,
      id,
      apiKey: "fake-one-image-key",
      maxImagesPerPrompt: 1,
    });
    input.currentTurnImages = [
      { name: "first.png", mimeType: "image/png", data: new Uint8Array([1]) },
      { name: "second.png", mimeType: "image/png", data: new Uint8Array([2]) },
    ];
    providerState.stream.mockImplementation((target: Model<"openai-completions">) =>
      stream(target, message(target, [], "error", "429 quota exhausted")),
    );
    const error = await run(input).catch((error: Error) => error);
    expect(JSON.parse((error as Error).message).backups).toEqual([
      {
        provider: backupA.provider,
        modelId: backupA.id,
        status: "skipped",
        reason: "The request exceeds the backup model's image limit.",
      },
    ]);
    expect(providerState.stream).toHaveBeenCalledTimes(1);
  });

  it("refuses more user images than the model's limit as a model choice the user fixes", async () => {
    const input = request([]);
    input.model = { ...input.model, maxImagesPerPrompt: 1 };
    input.currentTurnImages = [
      { name: "first.png", mimeType: "image/png", data: new Uint8Array([1]) },
      { name: "second.png", mimeType: "image/png", data: new Uint8Array([2]) },
    ];
    await expect(run(input)).rejects.toMatchObject({
      name: "ModelAccountError",
      message: "This model's image limit is 1. Send fewer images or choose another model.",
    });
  });

  it("uses a vision backup when the primary cannot fit the current turn’s images", async () => {
    const input = request([
      { provider: backupB.provider, id: backupB.id, apiKey: "fake-key", maxImagesPerPrompt: 2 },
    ]);
    input.model = { ...input.model, maxImagesPerPrompt: 1 };
    input.currentTurnImages = [
      { name: "first.png", mimeType: "image/png", data: new Uint8Array([1]) },
      { name: "second.png", mimeType: "image/png", data: new Uint8Array([2]) },
    ];
    providerState.stream.mockImplementation((target) =>
      stream(target, message(target, [{ type: "text", text: "Ready" }], "stop")),
    );

    await expect(run(input)).resolves.toContainEqual(
      expect.objectContaining({ type: "done", text: "Ready" }),
    );
    expect(providerState.stream).toHaveBeenCalledOnce();
    const [target, context] = providerState.stream.mock.calls[0]!;
    expect(target.id).toBe(backupB.id);
    expect(countContextImages(context)).toBe(2);
  });

  it("uses a backup after a provider returns malformed error metadata", async () => {
    const input = request([{ provider: backupA.provider, id: backupA.id, apiKey: "fake-key" }]);
    const unavailable = `503: ${JSON.stringify({
      status: { toString: null },
      error: { code: { toString: null }, message: "Service unavailable" },
    })}`;
    providerState.stream.mockImplementation((target) =>
      stream(
        target,
        target.provider === primary.provider
          ? message(target, [], "error", unavailable)
          : message(target, [{ type: "text", text: "Ready" }], "stop"),
      ),
    );

    await expect(run(input)).resolves.toContainEqual(
      expect.objectContaining({ type: "done", text: "Ready" }),
    );
    expect(providerState.stream.mock.calls.map(([target]) => target.id)).toEqual([
      primary.id,
      backupA.id,
    ]);
  });

  it("uses a smaller backup on the context its own policy shortens to fit", async () => {
    const input = request([{ provider: backupA.provider, id: backupA.id }]);
    input.resolveFallbackModel = async (provider, id) => ({
      provider,
      id,
      apiKey: "fake-small-window-key",
    });
    // Each turn alone fits the 8K backup; together they fit only the 32K primary.
    input.history = Array.from({ length: 8 }, (_, index) => ({
      id: `older-${index}`,
      role: index % 2 ? ("assistant" as const) : ("user" as const),
      content: `Older turn ${index}. `.repeat(400),
    })) as AgentRunRequest["history"];
    const sent: { provider: string; messages: number }[] = [];
    providerState.stream.mockImplementation(
      (target: Model<"openai-completions">, context: { messages: unknown[] }) => {
        sent.push({ provider: target.provider, messages: context.messages.length });
        return target.provider === primary.provider
          ? stream(target, message(target, [], "error", "429 quota exhausted"))
          : stream(target, message(target, [{ type: "text", text: "done" }], "stop"));
      },
    );
    await run(input);
    expect(sent.map((call) => call.provider)).toEqual([primary.provider, backupA.provider]);
    expect(sent[1]!.messages).toBeLessThan(sent[0]!.messages);
  });

  it("uses a backup when its context policy fits a turn near the window limit", async () => {
    const input = request([{ provider: backupA.provider, id: backupA.id, apiKey: "fake-key" }]);
    input.history = [{ id: "older", role: "user", content: "Earlier conversation. ".repeat(870) }];
    providerState.stream.mockImplementation((target) =>
      stream(
        target,
        target.provider === primary.provider
          ? message(target, [], "error", "429 quota exhausted")
          : message(target, [{ type: "text", text: "Ready" }], "stop"),
      ),
    );

    await expect(run(input)).resolves.toContainEqual(
      expect.objectContaining({ type: "done", text: "Ready" }),
    );
    const [, backupContext, backupOptions] = providerState.stream.mock.calls[1]!;
    expect(estimateModelContextTokens(backupContext) + backupOptions.maxTokens).toBeGreaterThan(
      backupA.contextWindow,
    );
    expect(providerState.stream.mock.calls.map(([target]) => target.id)).toEqual([
      primary.id,
      backupA.id,
    ]);
  });

  it("uses a larger backup when the current request cannot fit before the primary call", async () => {
    const warn = vi.spyOn(getLogger(), "warn");
    const smallPrimary = { ...primary, contextWindow: 2_048 };
    providerState.models.set(
      `${primary.provider}/${primary.id}`,
      smallPrimary as unknown as Record<string, unknown>,
    );
    const input = request([{ provider: backupB.provider, id: backupB.id }]);
    input.contextStrategy = "retrieval";
    input.prompt = "Keep this current request intact. ".repeat(500);
    input.resolveFallbackModel = async (provider, id) => ({
      provider,
      id,
      apiKey: "fake-large-window-key",
    });
    providerState.stream.mockImplementation((target: Model<"openai-completions">) =>
      stream(target, message(target, [{ type: "text", text: "done" }], "stop")),
    );

    await run(input);

    expect(providerState.stream.mock.calls.map(([target]) => target.id)).toEqual([backupB.id]);
    expect(providerState.stream.mock.calls[0]?.[1].messages).toContainEqual(
      expect.objectContaining({
        role: "user",
        content: expect.arrayContaining([
          expect.objectContaining({ type: "text", text: input.prompt }),
        ]),
      }),
    );
    expect(warn).toHaveBeenCalledWith("model.context_limit.exceeded", {
      runId: input.runId,
      provider: primary.provider,
      model: primary.id,
      reason: "protected_turn",
      contextWindow: 2_048,
      outputReserve: expect.any(Number),
      fixedTokens: expect.any(Number),
      protectedTokens: expect.any(Number),
      protectedToolStepTokens: 0,
      protectedToolResults: 0,
      protectedHistoryResults: 0,
    });
  });

  it("skips a text-only backup when the run still requires image input", async () => {
    providerState.models.set(`${primary.provider}/${primary.id}`, {
      ...primary,
      contextWindow: 2_048,
    });
    providerState.models.set(`${backupA.provider}/${backupA.id}`, { ...backupA, input: ["text"] });
    const input = request([
      { provider: backupA.provider, id: backupA.id, apiKey: "fake-text-key" },
      { provider: backupB.provider, id: backupB.id, apiKey: "fake-vision-key" },
    ]);
    input.currentRunRequiresImageInput = true;
    input.prompt = "Keep this current request intact. ".repeat(500);
    providerState.stream.mockImplementation((target) =>
      stream(target, message(target, [{ type: "text", text: "Ready" }], "stop")),
    );

    await expect(run(input)).resolves.toContainEqual(
      expect.objectContaining({ type: "done", text: "Ready" }),
    );
    expect(providerState.stream.mock.calls.map(([target]) => target.id)).toEqual([backupB.id]);
  });

  it("reports only the active backup's overflow after it completes a tool step", async () => {
    const name = "mcp__fixture__read";
    const input = request([{ provider: backupA.provider, id: backupA.id, apiKey: "fake-key" }]);
    input.tools = [{ ...input.tools[0]!, name, readOnly: true }];
    input.verbatimMcpServers = { ids: [], slugs: ["fixture"] };
    input.executeTool = vi.fn(async () => ({ text: "Keep the evidence whole. ".repeat(2_000) }));
    providerState.stream.mockImplementation((target) =>
      stream(
        target,
        target.provider === primary.provider
          ? message(target, [], "error", "429 quota exhausted")
          : message(
              target,
              [{ type: "toolCall", id: "read", name, arguments: { value: "fixture" } }],
              "toolUse",
            ),
      ),
    );

    await expect(run(input)).rejects.toMatchObject({
      message: VERBATIM_TOOL_RESULT_TOO_LARGE_ERROR,
    });
    expect(input.executeTool).toHaveBeenCalledOnce();
    expect(providerState.stream).toHaveBeenCalledTimes(2);
  });

  it("still skips a smaller backup when the context strategy keeps the transcript as is", async () => {
    const input = request([{ provider: backupA.provider, id: backupA.id }]);
    input.contextStrategy = "current";
    input.resolveFallbackModel = async (provider, id) => ({
      provider,
      id,
      apiKey: "fake-small-window-key",
    });
    input.history = Array.from({ length: 8 }, (_, index) => ({
      id: `older-${index}`,
      role: index % 2 ? ("assistant" as const) : ("user" as const),
      content: `Older turn ${index}. `.repeat(400),
    })) as AgentRunRequest["history"];
    providerState.stream.mockImplementation((target: Model<"openai-completions">) =>
      stream(target, message(target, [], "error", "429 quota exhausted")),
    );
    const error = await run(input).catch((error: Error) => error);
    expect(JSON.parse((error as Error).message).backups).toEqual([
      {
        provider: backupA.provider,
        modelId: backupA.id,
        status: "skipped",
        reason: "Conversation exceeds the backup model's context limit.",
      },
    ]);
    expect(providerState.stream).toHaveBeenCalledTimes(1);
  });

  it("still skips a backup whose window cannot hold the instructions", async () => {
    const input = request([{ provider: backupA.provider, id: backupA.id }]);
    input.instructions = "Mandatory instruction. ".repeat(4_000);
    input.resolveFallbackModel = async (provider, id) => ({
      provider,
      id,
      apiKey: "fake-small-window-key",
    });
    providerState.stream.mockImplementation((target: Model<"openai-completions">) =>
      stream(target, message(target, [], "error", "429 quota exhausted")),
    );
    const error = await run(input).catch((error: Error) => error);
    expect(JSON.parse((error as Error).message).backups).toEqual([
      {
        provider: backupA.provider,
        modelId: backupA.id,
        status: "skipped",
        reason: "Conversation exceeds the backup model's context limit.",
      },
    ]);
    expect(providerState.stream).toHaveBeenCalledTimes(1);
  });

  it("retains the primary failure when a backup fails for a different reason", async () => {
    providerState.stream.mockImplementation((target: Model<"openai-completions">) =>
      stream(
        target,
        message(
          target,
          [],
          "error",
          target.provider === primary.provider ? "429 quota exhausted" : "400 Invalid request",
        ),
      ),
    );
    const error = await run(
      request([{ provider: backupA.provider, id: backupA.id, apiKey: "fake-backup" }]),
    ).catch((error: Error) => error);
    const diagnostic = JSON.parse((error as Error).message);
    expect(diagnostic.primaryError).toBe("429 quota exhausted");
    expect(diagnostic.backups[0]).toMatchObject({
      status: "failed",
      reason: "400 Invalid request",
    });
  });

  it("does not claim exhaustion when an error leaves an untried backup", async () => {
    providerState.stream.mockImplementation((target: Model<"openai-completions">) =>
      stream(
        target,
        message(
          target,
          [],
          "error",
          target.provider === primary.provider ? "429 quota exhausted" : "400 Invalid request",
        ),
      ),
    );
    const error = await run(
      request([
        { provider: backupA.provider, id: backupA.id, apiKey: "fake-backup-a" },
        { provider: backupB.provider, id: backupB.id, apiKey: "fake-backup-b" },
      ]),
    ).catch((error: Error) => error);
    expect((error as Error).message).toBe("400 Invalid request");
    expect(providerState.stream).toHaveBeenCalledTimes(2);
  });

  it("tries each backup once in order, then retries the last before surfacing exhaustion", async () => {
    providerState.stream.mockImplementation((target: Model<"openai-completions">) =>
      stream(target, message(target, [], "error", "529 overloaded_error")),
    );

    await expect(
      run(
        request([
          { provider: primary.provider, id: primary.id, apiKey: "duplicate-primary" },
          { provider: backupA.provider, id: backupA.id, apiKey: "fake-backup-a" },
          { provider: backupA.provider, id: backupA.id, apiKey: "duplicate-backup" },
          { provider: backupB.provider, id: backupB.id, apiKey: "fake-backup-b" },
        ]),
      ),
    ).rejects.toThrow(/overloaded_error/);

    expect(
      providerState.stream.mock.calls.map(
        ([target]) => (target as Model<"openai-completions">).provider,
      ),
    ).toEqual([primary.provider, backupA.provider, ...Array<string>(4).fill(backupB.provider)]);
  });

  it("skips a backup that cannot fit the actual prompt and selects the next smaller-than-primary fit", async () => {
    const input = request([
      { provider: backupA.provider, id: backupA.id, apiKey: "small...key" },
      { provider: backupB.provider, id: backupB.id, apiKey: "fitti...key" },
    ]);
    input.prompt = "x".repeat(24_000);
    providerState.stream.mockImplementation((target: Model<"openai-completions">) =>
      target.provider === primary.provider
        ? stream(target, message(target, [], "error", "429 rate_limit_error"))
        : stream(target, message(target, [{ type: "text", text: "fit" }], "stop")),
    );

    await run(input);

    expect(
      providerState.stream.mock.calls.map(
        ([target]) => (target as Model<"openai-completions">).provider,
      ),
    ).toEqual([primary.provider, backupB.provider]);
  });

  it("uses a small-context backup when the actual input and configured output fit", async () => {
    const smallContextBackup = model("provider-small", "small-context", 2_048);
    providerState.models.set(
      `${smallContextBackup.provider}/${smallContextBackup.id}`,
      smallContextBackup as unknown as Record<string, unknown>,
    );
    const input = request([
      {
        provider: smallContextBackup.provider,
        id: smallContextBackup.id,
        apiKey: "small...key",
        maxTokens: 512,
      },
    ]);
    providerState.stream.mockImplementation((target: Model<"openai-completions">) =>
      target.provider === primary.provider
        ? stream(target, message(target, [], "error", "429 rate_limit_error"))
        : stream(target, message(target, [{ type: "text", text: "fits" }], "stop")),
    );

    await run(input);

    expect(
      providerState.stream.mock.calls.map(
        ([target]) => (target as Model<"openai-completions">).provider,
      ),
    ).toEqual([primary.provider, smallContextBackup.provider]);
  });

  it("runs a backup without reasoning with thinking off when the primary thinks", async () => {
    const reasoningPrimary = { ...primary, reasoning: true };
    const textOnlyBackup = { ...backupA, reasoning: false };
    providerState.models.set(`${primary.provider}/${primary.id}`, reasoningPrimary);
    providerState.models.set(`${backupA.provider}/${backupA.id}`, textOnlyBackup);
    const input = request([
      { provider: backupA.provider, id: backupA.id, apiKey: "text-only-key" },
    ]);
    input.model.reasoning = true;
    input.model.thinkingLevel = "high";
    providerState.stream.mockImplementation((target: Model<"openai-completions">) =>
      target.provider === primary.provider
        ? stream(target, message(target, [], "error", "429 rate_limit_error"))
        : stream(target, message(target, [{ type: "text", text: "backup answer" }], "stop")),
    );

    await run(input);

    expect(
      providerState.stream.mock.calls.map(
        ([target]) => (target as Model<"openai-completions">).provider,
      ),
    ).toEqual([primary.provider, backupA.provider]);
    expect(providerState.stream.mock.calls[1]?.[2]).toMatchObject({ reasoning: undefined });
  });

  it("uses a non-reasoning backup with an inherited thinking default after a local overflow", async () => {
    providerState.models.set(`${primary.provider}/${primary.id}`, {
      ...primary,
      contextWindow: 2_048,
    });
    const input = request([{ provider: backupA.provider, id: backupA.id }]);
    input.contextStrategy = "retrieval";
    input.prompt = "Keep this entire request. ".repeat(400);
    input.resolveFallbackModel = async (provider, id) => ({
      provider,
      id,
      apiKey: "fake-backup-key",
      thinkingLevel: "low",
    });
    providerState.stream.mockImplementation((target) =>
      stream(target, message(target, [{ type: "text", text: "Ready" }], "stop")),
    );

    await expect(run(input)).resolves.toContainEqual(
      expect.objectContaining({ type: "done", text: "Ready" }),
    );
    expect(providerState.stream).toHaveBeenCalledOnce();
    const [target, , options] = providerState.stream.mock.calls[0]!;
    expect(target.id).toBe(backupA.id);
    expect(options.reasoning).toBeUndefined();
  });

  it("runs a reasoning backup at its own effort, not the main model's", async () => {
    const reasoningPrimary = { ...primary, reasoning: true };
    const reasoningBackup = { ...backupA, reasoning: true };
    providerState.models.set(`${primary.provider}/${primary.id}`, reasoningPrimary);
    providerState.models.set(`${backupA.provider}/${backupA.id}`, reasoningBackup);
    const input = request([
      { provider: backupA.provider, id: backupA.id, apiKey: "reasoning-backup-key" },
    ]);
    input.model.reasoning = true;
    input.model.thinkingLevel = "high";
    providerState.stream.mockImplementation((target: Model<"openai-completions">) =>
      target.provider === primary.provider
        ? stream(target, message(target, [], "error", "429 rate_limit_error"))
        : stream(target, message(target, [{ type: "text", text: "backup answer" }], "stop")),
    );

    await run(input);

    expect(providerState.stream.mock.calls[1]?.[2]).toMatchObject({ reasoning: "medium" });
  });

  it("keeps a backup's own effort when its role row sets one", async () => {
    const reasoningPrimary = { ...primary, reasoning: true };
    providerState.models.set(`${primary.provider}/${primary.id}`, reasoningPrimary);
    providerState.models.set(`${backupA.provider}/${backupA.id}`, {
      ...backupA,
      reasoning: true,
    });
    const input = request([
      {
        provider: backupA.provider,
        id: backupA.id,
        apiKey: "reasoning-backup-key",
        thinkingLevel: "low",
      },
    ]);
    input.model.reasoning = true;
    input.model.thinkingLevel = "high";
    providerState.stream.mockImplementation((target: Model<"openai-completions">) =>
      target.provider === primary.provider
        ? stream(target, message(target, [], "error", "429 rate_limit_error"))
        : stream(target, message(target, [{ type: "text", text: "backup answer" }], "stop")),
    );

    await run(input);

    expect(providerState.stream.mock.calls[1]?.[2]).toMatchObject({ reasoning: "low" });
  });

  it.each([...IMAGE_RETURNING_COMPUTER_TOOLS, "write_effect"])(
    "requires image-capable backups only when %s can return screenshots",
    async (toolName) => {
      providerState.models.set(`${backupA.provider}/${backupA.id}`, {
        ...backupA,
        input: ["text"],
      });
      const input = request([
        { provider: backupA.provider, id: backupA.id, apiKey: "text-only-key" },
        { provider: backupB.provider, id: backupB.id, apiKey: "image-backup-key" },
      ]);
      input.tools = [{ ...input.tools[0]!, name: toolName }];
      providerState.stream.mockImplementation(
        (target: Model<"openai-completions">, context: Context) => {
          expect(countContextImages(context)).toBe(0);
          return target.provider === primary.provider
            ? stream(target, message(target, [], "error", "429 rate_limit_error"))
            : stream(target, message(target, [{ type: "text", text: "backup answer" }], "stop"));
        },
      );

      await run(input);

      expect(
        providerState.stream.mock.calls.map(
          ([target]) => (target as Model<"openai-completions">).provider,
        ),
      ).toEqual([
        primary.provider,
        IMAGE_RETURNING_COMPUTER_TOOLS.has(toolName) ? backupB.provider : backupA.provider,
      ]);
    },
  );

  it("skips backups that cannot accept the current image input", async () => {
    const textOnlyBackup = { ...backupA, input: ["text"] as ["text"] };
    providerState.models.set(`${backupA.provider}/${backupA.id}`, textOnlyBackup);
    const input = request([
      { provider: backupA.provider, id: backupA.id, apiKey: "text-only-key" },
      { provider: backupB.provider, id: backupB.id, apiKey: "image-backup-key" },
    ]);
    input.currentTurnImages = [
      { name: "fixture.png", mimeType: "image/png", data: new Uint8Array([1]) },
    ];
    providerState.stream.mockImplementation((target: Model<"openai-completions">) =>
      target.provider === primary.provider
        ? stream(target, message(target, [], "error", "429 rate_limit_error"))
        : stream(target, message(target, [{ type: "text", text: "image understood" }], "stop")),
    );

    await run(input);

    expect(
      providerState.stream.mock.calls.map(
        ([target]) => (target as Model<"openai-completions">).provider,
      ),
    ).toEqual([primary.provider, backupB.provider]);
  });

  it("skips a backup whose image limit is below the user's own images", async () => {
    const input = request([
      {
        provider: backupA.provider,
        id: backupA.id,
        apiKey: "one-image-key",
        maxImagesPerPrompt: 1,
      },
      { provider: backupB.provider, id: backupB.id, apiKey: "image-backup-key" },
    ]);
    input.currentTurnImages = [
      { name: "first.png", mimeType: "image/png", data: new Uint8Array([1]) },
      { name: "second.png", mimeType: "image/png", data: new Uint8Array([2]) },
    ];
    providerState.stream.mockImplementation((target: Model<"openai-completions">) =>
      target.provider === primary.provider
        ? stream(target, message(target, [], "error", "429 rate_limit_error"))
        : stream(target, message(target, [{ type: "text", text: "both images seen" }], "stop")),
    );

    const events = await run(input);

    expect(events.at(-1)).toEqual({ type: "done", text: "both images seen" });
    expect(
      providerState.stream.mock.calls.map(
        ([target]) => (target as Model<"openai-completions">).provider,
      ),
    ).toEqual([primary.provider, backupB.provider]);
  });

  it("uses a native vision backup with acceptsImages false after a 429", async () => {
    providerState.models.set(`${backupA.provider}/${backupA.id}`, {
      ...backupA,
      input: ["text", "image"],
    });
    const input = request([
      {
        provider: backupA.provider,
        id: backupA.id,
        apiKey: "vision-backup-key",
        acceptsImages: false,
      },
    ]);
    input.tools = [
      {
        name: "computer_observe",
        description: "Read the screen",
        inputSchema: { type: "object", properties: {} },
        readOnly: true,
      },
    ];
    providerState.stream.mockImplementation((target: Model<"openai-completions">) =>
      target.provider === primary.provider
        ? stream(target, message(target, [], "error", "429 rate_limit_error"))
        : stream(target, message(target, [{ type: "text", text: "saw the screen" }], "stop")),
    );

    const events = await run(input);

    expect(
      providerState.stream.mock.calls.map(
        ([target]) => (target as Model<"openai-completions">).provider,
      ),
    ).toEqual([primary.provider, backupA.provider]);
    expect(events.at(-1)).toEqual({ type: "done", text: "saw the screen" });
  });

  it("still skips a native text-only backup when screen tools can return images", async () => {
    providerState.models.set(`${backupA.provider}/${backupA.id}`, {
      ...backupA,
      input: ["text"],
    });
    const input = request([
      {
        provider: backupA.provider,
        id: backupA.id,
        apiKey: "text-only-key",
        acceptsImages: false,
      },
    ]);
    input.tools = [
      {
        name: "computer_observe",
        description: "Read the screen",
        inputSchema: { type: "object", properties: {} },
        readOnly: true,
      },
    ];
    providerState.stream.mockImplementation((target: Model<"openai-completions">) =>
      stream(target, message(target, [], "error", "429 rate_limit_error")),
    );

    await expect(run(input)).rejects.toThrow(/429 rate_limit_error/);
    expect(
      providerState.stream.mock.calls.map(
        ([target]) => (target as Model<"openai-completions">).provider,
      ),
    ).toEqual([primary.provider, primary.provider, primary.provider, primary.provider]);
  });

  it("skips an OpenAI-compatible backup with acceptsImages false and uses one with true", async () => {
    const refused = model("openai-compatible", "compat-refused", 16_384);
    const accepted = model("openai-compatible", "compat-accepted", 16_384);
    providerState.models.set(`${refused.provider}/${refused.id}`, {
      ...refused,
      input: ["text", "image"],
    });
    providerState.models.set(`${accepted.provider}/${accepted.id}`, {
      ...accepted,
      input: ["text", "image"],
    });
    const input = request([
      {
        provider: refused.provider,
        id: refused.id,
        apiKey: "compat-refused-key",
        baseUrl: "https://compat.invalid/v1",
        acceptsImages: false,
      },
      {
        provider: accepted.provider,
        id: accepted.id,
        apiKey: "compat-accepted-key",
        baseUrl: "https://compat.invalid/v1",
        acceptsImages: true,
      },
    ]);
    input.tools = [
      {
        name: "computer_observe",
        description: "Read the screen",
        inputSchema: { type: "object", properties: {} },
        readOnly: true,
      },
    ];
    providerState.stream.mockImplementation((target: Model<"openai-completions">) =>
      target.provider === primary.provider
        ? stream(target, message(target, [], "error", "429 rate_limit_error"))
        : stream(target, message(target, [{ type: "text", text: "compat saw it" }], "stop")),
    );

    const events = await run(input);

    expect(
      providerState.stream.mock.calls.map(([target]) => target as Model<"openai-completions">),
    ).toEqual([
      expect.objectContaining({ provider: primary.provider, id: primary.id }),
      expect.objectContaining({ provider: accepted.provider, id: accepted.id }),
    ]);
    expect(events.at(-1)).toEqual({ type: "done", text: "compat saw it" });
  });

  it("does not persist or start a backup when cancellation wins during credential resolution", async () => {
    const input = request([{ provider: backupA.provider, id: backupA.id }]);
    let releaseResolution: Deferred<AgentRunRequest["model"]> | undefined;
    input.resolveFallbackModel = vi.fn(() => {
      releaseResolution = deferred<AgentRunRequest["model"]>();
      return releaseResolution.promise;
    });
    const onModelChange = vi.fn(async () => undefined);
    input.onModelChange = onModelChange;
    providerState.stream.mockImplementation((target: Model<"openai-completions">) =>
      stream(
        target,
        target.provider === primary.provider
          ? message(target, [], "error", "429 rate_limit_error")
          : message(target, [{ type: "text", text: "must not start" }], "stop"),
      ),
    );
    const controller = new AbortController();
    const runtime = new PiAgentRuntime();
    const consume = async () => {
      try {
        for await (const _event of runtime.run(input, {
          operationId: "operation",
          traceId: "trace",
          spaceId: "space",
          userId: "user",
          signal: controller.signal,
        })) {
          // Drain the runtime stream while cancellation is tested.
        }
      } catch {
        // Cancellation is surfaced as a stopped run by the outer runtime.
      }
    };
    const running = consume();
    await vi.waitFor(() => expect(input.resolveFallbackModel).toHaveBeenCalledOnce());
    controller.abort();
    releaseResolution?.resolve({
      provider: backupA.provider,
      id: backupA.id,
      apiKey: "test-backup-key",
    });
    await running;

    expect(onModelChange).not.toHaveBeenCalled();
    expect(
      providerState.stream.mock.calls.map(
        ([target]) => (target as Model<"openai-completions">).provider,
      ),
    ).toEqual([primary.provider]);
  });

  it("skips a backup with changed credentials and uses only the next backup's credential", async () => {
    const input = request([
      { provider: backupA.provider, id: backupA.id },
      { provider: backupB.provider, id: backupB.id },
    ]);
    const resolveFallbackModel = vi.fn(async (provider: string, id: string) => {
      if (provider === backupA.provider) throw new Error("connected credential changed");
      return { provider, id, apiKey: "backup-only-key" };
    });
    input.resolveFallbackModel = resolveFallbackModel;
    const requestKeys: Array<string | undefined> = [];
    providerState.stream.mockImplementation(
      (target: Model<"openai-completions">, _context: unknown, options?: { apiKey?: string }) => {
        if (target.provider === primary.provider) {
          return stream(target, message(target, [], "error", "429 rate_limit_error"));
        }
        requestKeys.push(options?.apiKey);
        return stream(target, message(target, [{ type: "text", text: "safe" }], "stop"));
      },
    );

    const events = await run(input);

    expect(resolveFallbackModel).toHaveBeenNthCalledWith(
      1,
      backupA.provider,
      backupA.id,
      undefined,
    );
    expect(resolveFallbackModel).toHaveBeenNthCalledWith(
      2,
      backupB.provider,
      backupB.id,
      undefined,
    );
    expect(requestKeys).toEqual(["backup-only-key"]);
    expect(JSON.stringify(events)).not.toContain("backup-only-key");
  });

  it("falls back to the same model on another account's connection", async () => {
    const input = request([
      // The running connection is never its own backup.
      { provider: primary.provider, id: primary.id, connectionId: "personal" },
      { provider: primary.provider, id: primary.id, connectionId: "work" },
    ]);
    input.model = { ...input.model, connectionId: "personal" };
    const resolveFallbackModel = vi.fn(
      async (provider: string, id: string, connectionId?: string) => ({
        provider,
        id,
        connectionId,
        apiKey: "fake-work-key",
      }),
    );
    input.resolveFallbackModel = resolveFallbackModel;
    const requestKeys: Array<string | undefined> = [];
    providerState.stream.mockImplementation(
      (target: Model<"openai-completions">, _context: unknown, options?: { apiKey?: string }) => {
        requestKeys.push(options?.apiKey);
        return options?.apiKey === "fake-primary-key"
          ? stream(target, message(target, [], "error", "429 usage limit reached"))
          : stream(target, message(target, [{ type: "text", text: "from work" }], "stop"));
      },
    );

    const events = await run(input);

    expect(resolveFallbackModel).toHaveBeenCalledExactlyOnceWith(
      primary.provider,
      primary.id,
      "work",
    );
    expect(requestKeys.at(-1)).toBe("fake-work-key");
    expect(JSON.stringify(events)).toContain("from work");
  });
});

describe("Pi runtime thinking blocks bound to a different conversation", () => {
  const mismatch =
    '400 {"type":"error","error":{"type":"invalid_request_error","message":"Upstream request failed: [invalid_request_error] messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation."}}';
  const thinkingParts = (context: Context) =>
    context.messages.flatMap((entry) =>
      entry.role === "assistant" ? entry.content.filter((part) => part.type === "thinking") : [],
    );

  it("retries once without earlier thinking blocks and keeps dropping them for the run", async () => {
    providerState.stream
      .mockImplementationOnce(() =>
        stream(
          primary,
          message(
            primary,
            [
              { type: "thinking", thinking: "Plan the write.", thinkingSignature: "sig" },
              { type: "toolCall", id: "call-1", name: "write_effect", arguments: { value: "a" } },
            ],
            "toolUse",
          ),
        ),
      )
      .mockImplementationOnce(() => stream(primary, message(primary, [], "error", mismatch)))
      .mockImplementationOnce(() =>
        stream(
          primary,
          message(
            primary,
            [{ type: "toolCall", id: "call-2", name: "write_effect", arguments: { value: "b" } }],
            "toolUse",
          ),
        ),
      )
      .mockImplementation(() =>
        stream(primary, message(primary, [{ type: "text", text: "Done." }], "stop")),
      );
    const events = await run(request());
    expect(events.at(-1)).toEqual({ type: "done", text: "Done." });
    const contexts = providerState.stream.mock.calls.map(([, context]) => context as Context);
    expect(contexts).toHaveLength(4);
    expect(thinkingParts(contexts[1]!)).toHaveLength(1);
    expect(thinkingParts(contexts[2]!)).toEqual([]);
    expect(thinkingParts(contexts[3]!)).toEqual([]);
    expect(
      contexts[2]!.messages.some(
        (entry) =>
          entry.role === "assistant" && entry.content.some((part) => part.type === "toolCall"),
      ),
    ).toBe(true);
    expect(providerState.delay).not.toHaveBeenCalled();
  });

  it("leaves thinking from before a backup switch out, and keeps the backup's own", async () => {
    const input = request([{ provider: backupA.provider, id: backupA.id, apiKey: "backup-key" }]);
    let backupCalls = 0;
    providerState.stream.mockImplementation((target: Model<"openai-completions">) => {
      if (target.provider === primary.provider) {
        return providerState.stream.mock.calls.length === 1
          ? stream(
              target,
              message(
                target,
                [
                  { type: "thinking", thinking: "Primary plan.", thinkingSignature: "primary" },
                  {
                    type: "toolCall",
                    id: "call-1",
                    name: "write_effect",
                    arguments: { value: "a" },
                  },
                ],
                "toolUse",
              ),
            )
          : stream(target, message(target, [], "error", "429 rate_limit_error"));
      }
      backupCalls += 1;
      return backupCalls === 1
        ? stream(
            target,
            message(
              target,
              [
                { type: "thinking", thinking: "Backup plan.", thinkingSignature: "backup" },
                { type: "toolCall", id: "call-2", name: "write_effect", arguments: { value: "b" } },
              ],
              "toolUse",
            ),
          )
        : stream(target, message(target, [{ type: "text", text: "Done." }], "stop"));
    });

    const events = await run(input);

    expect(events.at(-1)).toEqual({ type: "done", text: "Done." });
    const contexts = providerState.stream.mock.calls.map(([, context]) => context as Context);
    expect(contexts).toHaveLength(4);
    expect(thinkingParts(contexts[1]!)).toEqual([
      expect.objectContaining({ thinkingSignature: "primary" }),
    ]);
    expect(thinkingParts(contexts[2]!)).toEqual([]);
    expect(thinkingParts(contexts[3]!)).toEqual([
      expect.objectContaining({ thinkingSignature: "backup" }),
    ]);
  });

  it("uses a backup that fits only without the thinking written before the switch", async () => {
    const thinking = "x".repeat(12_000);
    const input = request([
      { provider: backupA.provider, id: backupA.id, apiKey: "small-backup-key", maxTokens: 512 },
    ]);
    providerState.stream.mockImplementation((target: Model<"openai-completions">) => {
      if (target.provider !== primary.provider)
        return stream(target, message(target, [{ type: "text", text: "backup answer" }], "stop"));
      return providerState.stream.mock.calls.length === 1
        ? stream(
            target,
            message(
              target,
              [
                { type: "thinking", thinking, thinkingSignature: "primary" },
                { type: "toolCall", id: "call-1", name: "write_effect", arguments: { value: "a" } },
              ],
              "toolUse",
            ),
          )
        : stream(target, message(target, [], "error", "429 rate_limit_error"));
    });

    const events = await run(input);

    expect(events.at(-1)).toEqual({ type: "done", text: "backup answer" });
    const contexts = providerState.stream.mock.calls.map(([, context]) => context as Context);
    expect(
      providerState.stream.mock.calls.map(
        ([target]) => (target as Model<"openai-completions">).provider,
      ),
    ).toEqual([primary.provider, primary.provider, backupA.provider]);
    expect(thinkingParts(contexts[2]!)).toEqual([]);
  });

  it("surfaces the error when the retry without thinking blocks fails the same way", async () => {
    providerState.stream.mockImplementation(() =>
      stream(primary, message(primary, [], "error", mismatch)),
    );
    await expect(run(request())).rejects.toThrow("bound to a different conversation");
    expect(providerState.stream).toHaveBeenCalledTimes(2);
  });

  it("uses a backup that fits only after discarded thinking blocks are omitted", async () => {
    const thinking = "x".repeat(12_000);
    const input = request([
      { provider: backupA.provider, id: backupA.id, apiKey: "small-backup-key", maxTokens: 512 },
    ]);
    providerState.stream
      .mockImplementationOnce(() =>
        stream(
          primary,
          message(
            primary,
            [
              { type: "thinking", thinking, thinkingSignature: "sig" },
              { type: "toolCall", id: "call-1", name: "write_effect", arguments: { value: "a" } },
            ],
            "toolUse",
          ),
        ),
      )
      .mockImplementationOnce(() => stream(primary, message(primary, [], "error", mismatch)))
      .mockImplementation((target: Model<"openai-completions">) =>
        target.provider === primary.provider
          ? stream(target, message(target, [], "error", "429 rate_limit_error"))
          : stream(target, message(target, [{ type: "text", text: "backup answer" }], "stop")),
      );

    const events = await run(input);

    expect(events.at(-1)).toEqual({ type: "done", text: "backup answer" });
    expect(
      providerState.stream.mock.calls.map(
        ([target]) => (target as Model<"openai-completions">).provider,
      ),
    ).toEqual([primary.provider, primary.provider, primary.provider, backupA.provider]);
    const contexts = providerState.stream.mock.calls.map(([, context]) => context as Context);
    expect(thinkingParts(contexts[1]!)).toHaveLength(1);
    expect(thinkingParts(contexts[2]!)).toEqual([]);
    expect(thinkingParts(contexts[3]!)).toEqual([]);
    expect(providerState.delay).not.toHaveBeenCalled();
  });
});

describe("Pi runtime output reservation recovery", () => {
  const limited = model("openrouter", "fixture-limited", 32_768);
  const budgetError =
    '402: {"message":"This request requires more credits, or fewer max_tokens. You requested up to 4096 tokens, but can only afford 1024.","metadata":{"limit_source":"openrouter_credits"}}';

  function limitedRequest() {
    providerState.models.set(
      `${limited.provider}/${limited.id}`,
      limited as unknown as Record<string, unknown>,
    );
    return {
      ...request(),
      model: { provider: limited.provider, id: limited.id, apiKey: "fixture-key" },
    };
  }

  it("lowers the rejected reservation once and retains it through subsequent tool turns", async () => {
    const input = limitedRequest();
    const caps: number[] = [];
    providerState.stream.mockImplementation((target, _context, options) => {
      caps.push(options.maxTokens);
      if (caps.length === 1) return stream(target, message(target, [], "error", budgetError));
      if (caps.length === 2)
        return stream(
          target,
          message(
            target,
            [
              {
                type: "toolCall",
                id: "fixture-call",
                name: "write_effect",
                arguments: { value: "fixture" },
              },
            ],
            "toolUse",
          ),
        );
      return stream(target, message(target, [{ type: "text", text: "Ready" }], "stop"));
    });
    const events = await run(input);
    expect(caps).toEqual([4096, 1024, 1024]);
    expect(input.executeTool).toHaveBeenCalledOnce();
    expect(events).toContainEqual(expect.objectContaining({ type: "done", text: "Ready" }));
  });

  it("keeps the negotiated output reservation on its own connection", async () => {
    const input = {
      ...limitedRequest(),
      fallbackModels: [{ provider: limited.provider, id: limited.id, connectionId: "work" }],
    } as AgentRunRequest;
    input.model.connectionId = "personal";
    input.resolveFallbackModel = async (provider, id, connectionId) => ({
      provider,
      id,
      connectionId,
      apiKey: "fake-work-key",
    });
    providerState.stream
      .mockImplementationOnce((target) => stream(target, message(target, [], "error", budgetError)))
      .mockImplementationOnce((target) =>
        stream(target, message(target, [], "error", "413 Request too large")),
      )
      .mockImplementation((target) =>
        stream(target, message(target, [{ type: "text", text: "Ready" }], "stop")),
      );

    await run(input);
    expect(providerState.stream.mock.calls.map(([, , options]) => options.maxTokens)).toEqual([
      4096, 1024, 4096,
    ]);
  });

  it("never loops when the reduced request is rejected too", async () => {
    const input = limitedRequest();
    providerState.stream.mockImplementation((target) =>
      stream(target, message(target, [], "error", budgetError)),
    );
    await expect(run(input)).rejects.toThrow("This request requires more credits");
    expect(providerState.stream).toHaveBeenCalledTimes(2);
    expect(input.executeTool).not.toHaveBeenCalled();
  });

  it.each([
    ["text", 1],
    ["toolCall", 2],
  ] as const)(
    "with a partial %s block in the failed response calls the model %i time(s) and runs nothing",
    async (part, calls) => {
      const input = limitedRequest();
      providerState.stream.mockImplementation((target) =>
        stream(
          target,
          message(
            target,
            part === "text"
              ? [{ type: "text", text: "Partial" }]
              : [
                  {
                    type: "toolCall",
                    id: "fixture-call",
                    name: "write_effect",
                    arguments: { value: "fixture" },
                  },
                ],
            "error",
            budgetError,
          ),
        ),
      );
      await expect(run(input)).rejects.toThrow("This request requires more credits");
      // Text was shown, so it stays terminal; a tool call never ran, so the call is redone.
      expect(providerState.stream).toHaveBeenCalledTimes(calls);
      expect(input.executeTool).not.toHaveBeenCalled();
    },
  );

  it("does not treat a local reservation failure as a provider rejection", async () => {
    const input = limitedRequest();
    const beforeCall = vi.fn<ModelCallObserver["beforeCall"]>(async () => {
      throw new Error(budgetError);
    });
    await expect(
      run(
        input,
        [],
        new PiAgentRuntime({ modelCallObserver: { beforeCall, afterCall: async () => undefined } }),
      ),
    ).rejects.toThrow("This request requires more credits");
    expect(beforeCall).toHaveBeenCalledOnce();
    expect(providerState.stream).not.toHaveBeenCalled();
  });

  it("does not retry after the original request deadline", async () => {
    vi.useFakeTimers();
    const input = limitedRequest();
    providerState.stream.mockImplementation((target) => {
      vi.setSystemTime(Date.now() + MODEL_STREAM_TIMEOUT_MS + 1);
      return stream(target, message(target, [], "error", budgetError));
    });
    await expect(run(input)).rejects.toThrow("This request requires more credits");
    expect(providerState.stream).toHaveBeenCalledOnce();
  });
});

describe("Pi runtime account request ceilings", () => {
  it.each([false, true])(
    "handles a provider budget below mandatory context without retrying it (backup: %s)",
    async (withBackup) => {
      const targetModel = model("groq", "fixture-small-account", 32_768);
      providerState.models.set(
        `${targetModel.provider}/${targetModel.id}`,
        targetModel as unknown as Record<string, unknown>,
      );
      const input = {
        ...request(
          withBackup ? [{ provider: backupA.provider, id: backupA.id, apiKey: "fixture-key" }] : [],
        ),
        model: { provider: targetModel.provider, id: targetModel.id, apiKey: "fixture-key" },
        instructions: "Synthetic required instructions. ".repeat(200),
      };
      providerState.stream.mockImplementation((target) =>
        stream(
          target,
          target.provider === "groq"
            ? message(
                target,
                [],
                "error",
                '413: {"code":"rate_limit_exceeded","type":"tokens","message":"Request too large on tokens per minute (TPM): Limit 2000, Requested 3000, reduce your message size."}',
              )
            : message(target, [{ type: "text", text: "Ready" }], "stop"),
        ),
      );
      if (withBackup) {
        await expect(run(input)).resolves.toContainEqual(
          expect.objectContaining({ type: "done", text: "Ready" }),
        );
        expect(providerState.stream.mock.calls.map(([target]) => target.provider)).toEqual([
          "groq",
          backupA.provider,
        ]);
      } else {
        await expect(run(input)).rejects.toMatchObject({
          name: "ModelAccountError",
          message: MODEL_REQUEST_LIMIT_ERROR,
        });
        expect(providerState.stream).toHaveBeenCalledOnce();
      }
      expect(providerState.delay).not.toHaveBeenCalled();
      expect(input.executeTool).not.toHaveBeenCalled();
      expect(input.model).not.toHaveProperty("contextWindow");
    },
  );

  it.each(["prefix", "body"] as const)(
    "rebuilds a rejected Groq context once without changing settings (status in %s)",
    async (statusLocation) => {
      const targetModel = model("groq", "fixture-limited", 32_768);
      providerState.models.set(
        `${targetModel.provider}/${targetModel.id}`,
        targetModel as unknown as Record<string, unknown>,
      );
      const input = {
        ...request(),
        model: { provider: targetModel.provider, id: targetModel.id, apiKey: "fixture-key" },
        history: [{ role: "user" as const, content: "Synthetic older context. ".repeat(2000) }],
      };
      const body = JSON.stringify({
        ...(statusLocation === "body" ? { status: 413 } : {}),
        code: "rate_limit_exceeded",
        type: "tokens",
        message:
          "Request too large on tokens per minute (TPM): Limit 6000, Requested 7000, please reduce your message size.",
      });
      const rejection = statusLocation === "prefix" ? `Groq API error (413): ${body}` : body;
      const windows: number[] = [];
      const caps: number[] = [];
      providerState.stream.mockImplementation((target, _context, options) => {
        windows.push(target.contextWindow);
        caps.push(options.maxTokens);
        if (windows.length > 1) {
          expect(estimateModelContextTokens(_context)).toBeLessThan(
            target.contextWindow - options.maxTokens,
          );
        }
        return stream(
          target,
          windows.length === 1
            ? message(target, [], "error", rejection)
            : message(target, [{ type: "text", text: "Ready" }], "stop"),
        );
      });
      const events = await run(input);
      expect(windows).toEqual([32768, 5100]);
      expect(caps).toEqual([4096, 1275]);
      expect(input.model).not.toHaveProperty("contextWindow");
      expect(input.executeTool).not.toHaveBeenCalled();
      expect(events).toContainEqual(expect.objectContaining({ type: "done", text: "Ready" }));
    },
  );

  const llamaCppOverflow = (contextSize: number) =>
    `400: ${JSON.stringify({ code: 400, message: `request (19563 tokens) exceeds the available context size (${contextSize} tokens), try increasing it`, type: "exceed_context_size_error", n_prompt_tokens: 19563, n_ctx: contextSize })}`;
  const compatibleModel = () => {
    const targetModel = model("openai-compatible", "fixture-local", 262_144);
    providerState.models.set(
      `${targetModel.provider}/${targetModel.id}`,
      targetModel as unknown as Record<string, unknown>,
    );
    return {
      provider: targetModel.provider,
      id: targetModel.id,
      baseUrl: "http://127.0.0.1:8080/v1",
      apiKey: "fixture-key",
    };
  };

  it("rebuilds an OpenAI-compatible context once at the window the server reports", async () => {
    const input = {
      ...request(),
      model: compatibleModel(),
      history: [{ role: "user" as const, content: "Synthetic older context. ".repeat(2000) }],
    };
    const windows: number[] = [];
    providerState.stream.mockImplementation((target, context, options) => {
      windows.push(target.contextWindow);
      if (windows.length > 1) {
        expect(estimateModelContextTokens(context)).toBeLessThan(
          target.contextWindow - options.maxTokens,
        );
      }
      return stream(
        target,
        windows.length === 1
          ? message(target, [], "error", llamaCppOverflow(6000))
          : message(target, [{ type: "text", text: "Ready" }], "stop"),
      );
    });
    const events = await run(input);
    expect(windows).toEqual([262_144, 5100]);
    expect(input.model).not.toHaveProperty("contextWindow");
    expect(events).toContainEqual(expect.objectContaining({ type: "done", text: "Ready" }));
  });

  it("rebuilds only once and reports a context failure when the server rejects the rebuild", async () => {
    const input = {
      ...request(),
      model: compatibleModel(),
      history: [{ role: "user" as const, content: "Synthetic older context. ".repeat(2000) }],
    };
    providerState.stream.mockImplementation((target) =>
      stream(target, message(target, [], "error", llamaCppOverflow(6000))),
    );
    const failure = await run(input).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect(providerState.stream).toHaveBeenCalledTimes(2);
    expect(input.executeTool).not.toHaveBeenCalled();
    expect(normalizeRunError((failure as Error).message)).toMatchObject({ kind: "context" });
  });

  it("preserves the provider rejection when the active turn cannot fit the resized window", async () => {
    const input = {
      ...request(),
      model: compatibleModel(),
      prompt: "Synthetic required turn. ".repeat(1200),
    };
    const rejection = llamaCppOverflow(6000);
    providerState.stream.mockImplementation((target) =>
      stream(target, message(target, [], "error", rejection)),
    );

    const failure = await run(input).catch((error: Error) => error);
    expect(normalizeRunError((failure as Error).message)).toMatchObject({
      details: rejection,
      kind: "context",
      recovery: "model",
    });
    expect(providerState.stream).toHaveBeenCalledOnce();
  });

  it("reports a new local overflow after the resized request was accepted", async () => {
    const input = {
      ...request(),
      model: compatibleModel(),
      prompt: "Synthetic required turn. ".repeat(2_900),
    };
    const rejection = llamaCppOverflow(32_000).replaceAll("19563", "40000");
    providerState.stream.mockImplementation((target) =>
      stream(
        target,
        providerState.stream.mock.calls.length === 1
          ? message(target, [], "error", rejection)
          : message(target, [], "length"),
      ),
    );

    await expect(run(input)).rejects.toMatchObject({
      name: "ModelAccountError",
      message: MODEL_REQUIRED_CONTEXT_ERROR,
    });
    expect(providerState.stream).toHaveBeenCalledTimes(2);
  });

  it("keeps backup outcomes when the provider mentions a cancelled oversized request", async () => {
    const input = {
      ...request([{ provider: backupA.provider, id: backupA.id }]),
      model: compatibleModel(),
      prompt: "Synthetic required turn. ".repeat(1200),
    };
    const rejection = llamaCppOverflow(6000).replace("try increasing it", "request cancelled");
    providerState.stream.mockImplementation((target) =>
      stream(target, message(target, [], "error", rejection)),
    );

    const failure = await run(input).catch((error: Error) => error);
    expect(JSON.parse((failure as Error).message)).toMatchObject({
      primaryError: rejection,
      backups: [expect.objectContaining({ status: "skipped" })],
    });
  });

  it.each([false, true])(
    "reports a size rejection after a transient error and no usable backups (reported ceiling: %s)",
    async (reportedCeiling) => {
      const input = {
        ...request([{ provider: backupA.provider, id: backupA.id }]),
        model: compatibleModel(),
        prompt: "Synthetic required turn. ".repeat(1200),
      };
      const rejection = reportedCeiling ? llamaCppOverflow(6000) : "413: Request entity too large";
      providerState.stream.mockImplementation((target) =>
        stream(
          target,
          message(
            target,
            [],
            "error",
            providerState.stream.mock.calls.length === 1 ? "503 Service unavailable" : rejection,
          ),
        ),
      );

      const failure = await run(input).catch((error: Error) => error);
      expect(JSON.parse((failure as Error).message)).toMatchObject({ primaryError: rejection });
      expect(providerState.stream).toHaveBeenCalledTimes(2);
    },
  );

  it("redacts the saved provider rejection before reporting an exhausted backup chain", async () => {
    const shortBackup = { ...backupA, contextWindow: 2_048 };
    providerState.models.set(
      `${backupA.provider}/${backupA.id}`,
      shortBackup as unknown as Record<string, unknown>,
    );
    const input = {
      ...request([{ provider: backupA.provider, id: backupA.id, apiKey: "fake-backup-key" }]),
      model: compatibleModel(),
      prompt: "Synthetic required turn. ".repeat(1200),
    };
    const rejection = llamaCppOverflow(6000).replace(
      /}$/,
      ', "diagnostic":"Authorization: Bearer fixture-credential"}',
    );
    providerState.stream.mockImplementation((target) =>
      stream(target, message(target, [], "error", rejection)),
    );

    const failure = await run(input).catch((error: Error) => error);
    const stored = JSON.parse((failure as Error).message);
    expect(stored.primaryError).toContain("Bearer [redacted]");
    expect(stored.primaryError).toContain("6000");
    expect(stored.backups).toContainEqual(expect.objectContaining({ status: "skipped" }));
  });

  it("preserves a size rejection status without a provider error message", async () => {
    const input = { ...request(), model: compatibleModel() };
    providerState.stream.mockImplementation((target, _context, options) => {
      const events = new AssistantMessageEventStream();
      void (async () => {
        await options.onResponse({ status: 413, headers: {} }, target);
        const failure = message(target, [], "error");
        events.push({ type: "error", reason: "error", error: failure });
        events.end(failure);
      })();
      return events;
    });

    const failure = await run(input).catch((error: Error) => error);
    expect(failure).toMatchObject({ name: "ModelAccountError" });
    expect(normalizeRunError((failure as Error).message)).toMatchObject({
      status: 413,
      kind: "context",
      recovery: "model",
    });
  });

  it("keeps the final 5xx after an earlier 409 in the same provider stream", async () => {
    const input = { ...request(), model: compatibleModel() };
    const detail = "503: Service unavailable";
    providerState.stream.mockImplementation((target, _context, options) => {
      const events = new AssistantMessageEventStream();
      void (async () => {
        await options.onResponse({ status: 409, headers: {} }, target);
        await options.onResponse({ status: 503, headers: {} }, target);
        const failure = message(target, [], "error", detail);
        events.push({ type: "error", reason: "error", error: failure });
        events.end(failure);
      })();
      return events;
    });

    const failure = await run(input).catch((error: Error) => error);
    expect(normalizeRunError((failure as Error).message)).toMatchObject({
      details: detail,
      status: 503,
    });
  });

  it("prefers the HTTP status to a numeric error code in the response body", async () => {
    const input = { ...request(), model: compatibleModel() };
    const detail = JSON.stringify({ code: 400, message: "The model endpoint is paused." });
    providerState.stream.mockImplementation((target, _context, options) => {
      const events = new AssistantMessageEventStream();
      void (async () => {
        await options.onResponse({ status: 409, headers: {} }, target);
        const failure = message(target, [], "error", detail);
        events.push({ type: "error", reason: "error", error: failure });
        events.end(failure);
      })();
      return events;
    });

    const failure = await run(input).catch((error: Error) => error);
    expect(failure).toMatchObject({ name: "ModelAccountError" });
    expect(normalizeRunError((failure as Error).message)).toMatchObject({
      details: `409: ${detail}`,
      status: 409,
      kind: "model",
      recovery: "model",
    });
  });

  it.each([
    ["a paused endpoint", "Service unavailable. The model endpoint is paused."],
    ["a transient conflict", "Service unavailable."],
  ])("uses a backup after a body-only response for %s", async (_description, diagnostic) => {
    const input = request([{ provider: backupA.provider, id: backupA.id, apiKey: "fake-key" }]);
    const detail = JSON.stringify({ message: diagnostic });
    providerState.stream.mockImplementation((target, _context, options) => {
      if (target.id === backupA.id)
        return stream(target, message(target, [{ type: "text", text: "Ready" }], "stop"));
      const events = new AssistantMessageEventStream();
      void (async () => {
        await options.onResponse({ status: 409, headers: {} }, target);
        const failure = message(target, [], "error", detail);
        events.push({ type: "error", reason: "error", error: failure });
        events.end(failure);
      })();
      return events;
    });

    await expect(run(input)).resolves.toContainEqual(
      expect.objectContaining({ type: "done", text: "Ready" }),
    );
    expect(providerState.stream.mock.calls.map(([target]) => target.id)).toEqual([
      primary.id,
      backupA.id,
    ]);
  });

  it("preserves HTTP 413 when a reported context ceiling cannot fit the instructions", async () => {
    const input = {
      ...request([{ provider: backupA.provider, id: backupA.id }]),
      model: compatibleModel(),
      instructions: "Synthetic required instructions. ".repeat(200),
    };
    const rejection = llamaCppOverflow(2000).replace("400:", "413:");
    providerState.stream.mockImplementation((target) =>
      stream(target, message(target, [], "error", rejection)),
    );

    const failure = await run(input).catch((error: Error) => error);
    expect(JSON.parse((failure as Error).message)).toMatchObject({ primaryError: rejection });
    expect(normalizeRunError((failure as Error).message)).toMatchObject({
      status: 413,
      kind: "context",
      recovery: "model",
    });
    expect(providerState.stream).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    "reports a too-small OpenAI-compatible window without retrying it (backup: %s)",
    async (withBackup) => {
      const input = {
        ...request(
          withBackup ? [{ provider: backupA.provider, id: backupA.id, apiKey: "fixture-key" }] : [],
        ),
        model: compatibleModel(),
        instructions: "Synthetic required instructions. ".repeat(200),
      };
      providerState.stream.mockImplementation((target) =>
        stream(
          target,
          target.provider === "openai-compatible"
            ? message(target, [], "error", llamaCppOverflow(2000))
            : message(target, [{ type: "text", text: "Ready" }], "stop"),
        ),
      );
      if (withBackup) {
        await expect(run(input)).resolves.toContainEqual(
          expect.objectContaining({ type: "done", text: "Ready" }),
        );
        expect(providerState.stream.mock.calls.map(([target]) => target.provider)).toEqual([
          "openai-compatible",
          backupA.provider,
        ]);
      } else {
        await expect(run(input)).rejects.toMatchObject({
          name: "ModelAccountError",
          message: MODEL_CONTEXT_TOO_SMALL_ERROR,
        });
        expect(providerState.stream).toHaveBeenCalledOnce();
      }
      expect(providerState.delay).not.toHaveBeenCalled();
      expect(input.executeTool).not.toHaveBeenCalled();
      expect(input.model).not.toHaveProperty("contextWindow");
    },
  );
});

describe("Pi runtime fallback error classes and mid-run switches", () => {
  const providers = (): string[] =>
    providerState.stream.mock.calls.map(
      ([target]) => (target as Model<"openai-completions">).provider,
    );
  const backups = () => [{ provider: backupA.provider, id: backupA.id, apiKey: "fake-backup-a" }];

  it.each([
    ["429 rate limit", "429 rate_limit_error: Number of request tokens has exceeded your limit"],
  ])("switches to the backup on %s", async (_name, error) => {
    providerState.stream.mockImplementation((target: Model<"openai-completions">) =>
      target.provider === primary.provider
        ? stream(target, message(target, [], "error", error))
        : stream(target, message(target, [{ type: "text", text: "from backup" }], "stop")),
    );

    const events = await run(request(backups()));

    expect(providers()).toEqual([primary.provider, backupA.provider]);
    expect(events).toContainEqual(expect.objectContaining({ type: "text", text: "from backup" }));
  });

  it("leaves retries to the backup instead of the provider SDK", async () => {
    vi.stubEnv("MODEL_STREAM_MAX_RETRIES", "1");
    try {
      providerState.stream.mockImplementation((target: Model<"openai-completions">) =>
        stream(target, message(target, [{ type: "text", text: "Ready" }], "stop")),
      );

      await run(request(backups()));
      await run(request());

      // A hung primary would otherwise wait out its timeout twice before the switch.
      expect(providerState.stream.mock.calls.map(([, , options]) => options.maxRetries)).toEqual([
        0, 1,
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("runs the backup's own tool call after a primary tool call, never replaying the first", async () => {
    const input = request(backups());
    const executeTool = vi.mocked(input.executeTool!);
    const call = (id: string, value: string) => ({
      type: "toolCall" as const,
      id,
      name: "write_effect",
      arguments: { value },
    });
    let primaryCalls = 0;
    let backupCalls = 0;
    providerState.stream.mockImplementation((target: Model<"openai-completions">) => {
      if (target.provider === primary.provider) {
        primaryCalls += 1;
        return primaryCalls === 1
          ? stream(target, message(target, [call("first", "one")], "toolUse"))
          : stream(target, message(target, [], "error", "529 overloaded_error"));
      }
      backupCalls += 1;
      return backupCalls === 1
        ? stream(target, message(target, [call("second", "two")], "toolUse"))
        : stream(target, message(target, [{ type: "text", text: "done" }], "stop"));
    });

    await run(input);

    expect(executeTool.mock.calls.map(([, args]) => args)).toEqual([
      { value: "one" },
      { value: "two" },
    ]);
    expect(providers()).toEqual([
      primary.provider,
      primary.provider,
      backupA.provider,
      backupA.provider,
    ]);
  });
});

describe("Pi runtime reasoning efforts an endpoint refuses", () => {
  const refused =
    '400: {"message":"reasoning_effort must be one of: low, medium, high, max","type":"invalid_request_error","param":"","code":null}';

  it.each([
    [
      '400: {"message":"`reasoning_effort` is not supported with this model"}',
      "medium",
      ["medium", "off", "off"],
    ],
    [refused, "minimal", ["minimal", "low", "low"]],
    [refused, "off", ["off", "off", "off"]],
    ["400: Unsupported reasoning effort", "off", ["off", "off", "off"]],
    [
      "400: reasoning_effort must be one of: medium, high",
      "off",
      ["minimal", "medium", "medium"],
      null,
    ],
    [
      'Compatible API error (400): {"message":"Unsupported value: \'minimal\' is not supported with this model. Supported values are: \'medium\'.","type":"invalid_request_error","param":"reasoning.effort","code":"unsupported_value"}',
      "minimal",
      ["minimal", "medium", "medium"],
    ],
    [
      '400: {"code":400,"message":"reasoning_effort \\"medium\\" is not supported by the chat template, supported levels: low, high, xhigh","type":"invalid_request_error"}',
      "medium",
      ["medium", "high", "high"],
    ],
  ] as const)(
    "retries %s at %s with an accepted effort for the rest of the run",
    async (errorMessage, thinkingLevel, sentLevels, off: "none" | null = "none") => {
      providerState.models.set(`${primary.provider}/${primary.id}`, {
        ...primary,
        reasoning: true,
        thinkingLevelMap: { off, xhigh: "xhigh", max: "max" },
      });
      const input = request();
      input.model.thinkingLevel = thinkingLevel;
      providerState.stream
        .mockImplementationOnce((target: Model<"openai-completions">) =>
          stream(target, message(target, [], "error", errorMessage)),
        )
        .mockImplementationOnce((target: Model<"openai-completions">) =>
          stream(
            target,
            message(
              target,
              [{ type: "toolCall", id: "call-1", name: "write_effect", arguments: { value: "a" } }],
              "toolUse",
            ),
          ),
        )
        .mockImplementation((target: Model<"openai-completions">) =>
          stream(target, message(target, [{ type: "text", text: "Done." }], "stop")),
        );

      const events = await run(input);

      expect(events.at(-1)).toEqual({ type: "done", text: "Done." });
      const calls = providerState.stream.mock.calls as [
        Model<"openai-completions">,
        unknown,
        { reasoning?: ModelThinkingLevel } | undefined,
      ][];
      expect(calls.map(([, , options]) => options?.reasoning ?? "off")).toEqual(sentLevels);
      expect(calls.slice(1).map(([target]) => target.thinkingLevelMap?.off)).toEqual(
        thinkingLevel === "off" ? [null, null] : [undefined, undefined],
      );
    },
  );

  it("recovers from the output limit below a refused effort, not back at the one that ran out", async () => {
    providerState.models.set(`${primary.provider}/${primary.id}`, { ...primary, reasoning: true });
    const input = request();
    input.model.thinkingLevel = "high";
    input.model.maxTokens = 4_096;
    const sent: string[] = [];
    providerState.stream.mockImplementation(
      (
        target: Model<"openai-completions">,
        _context: unknown,
        options?: { reasoning?: ModelThinkingLevel },
      ) => {
        const effort = clampThinkingLevel(target, options?.reasoning ?? "off");
        sent.push(effort);
        if (effort === "high") return stream(target, message(target, [], "length"));
        if (effort === "low")
          return stream(target, message(target, [{ type: "text", text: "Done." }], "stop"));
        return stream(
          target,
          message(
            target,
            [],
            "error",
            `400: {"message":"reasoning_effort \\"${effort}\\" is not supported, supported levels: low, high"}`,
          ),
        );
      },
    );

    const events = await run(input);

    expect(sent).toEqual(["high", "medium", "low"]);
    expect(events.at(-1)).toEqual({ type: "done", text: "Done." });
  });
});

describe("Pi runtime token pacer hook", () => {
  const local = model("local", "primary", 32_768);
  const localRequest = () => {
    const input = request();
    input.model = {
      provider: local.provider,
      id: local.id,
      apiKey: "fake-key",
    } as typeof input.model;
    providerState.models.set(
      `${local.provider}/${local.id}`,
      local as unknown as Record<string, unknown>,
    );
    return input;
  };
  const reply = () => stream(local, message(local, [{ type: "text", text: "Done." }], "stop"));

  it("reserves the prompt before the call and settles it with the reported tokens", async () => {
    vi.stubEnv("RAKAZO_LOCAL_TOKENS_PER_MINUTE", "123456");
    const slot = { settle: vi.fn(), release: vi.fn() };
    const acquire = vi.spyOn(sharedTokenPacer, "acquire").mockResolvedValue({ slot, waitedMs: 0 });
    providerState.stream.mockImplementation(reply);
    await run(localRequest());
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(acquire.mock.calls[0]?.[0]).toBe("local|https://models.invalid/v1");
    expect(acquire.mock.calls[0]?.[2]).toBe(123_456);
    expect(acquire.mock.invocationCallOrder[0]).toBeLessThan(
      providerState.stream.mock.invocationCallOrder[0] ?? 0,
    );
    expect(slot.settle).toHaveBeenCalledWith(4);
  });

  it("charges a completed reply before retrying a text tool call", async () => {
    vi.stubEnv("RAKAZO_LOCAL_TOKENS_PER_MINUTE", "123456");
    const slot = { settle: vi.fn(), release: vi.fn() };
    vi.spyOn(sharedTokenPacer, "acquire").mockResolvedValue({ slot, waitedMs: 0 });
    const first = message(local, [{ type: "text", text: "<|DSML|calls>" }], "stop");
    first.usage.cacheRead = 7;
    providerState.stream
      .mockImplementationOnce(() => stream(local, first))
      .mockImplementation(reply);
    await run(localRequest());
    expect(slot.settle.mock.calls).toEqual([[11], [4]]);
    expect(slot.release).not.toHaveBeenCalled();
  });

  it("does not pace when the limit is unset or the provider is not local", async () => {
    const acquire = vi.spyOn(sharedTokenPacer, "acquire");
    providerState.stream.mockImplementation(reply);
    await run(localRequest());
    vi.stubEnv("RAKAZO_LOCAL_TOKENS_PER_MINUTE", "123456");
    providerState.stream.mockImplementation(() =>
      stream(primary, message(primary, [{ type: "text", text: "Done." }], "stop")),
    );
    await run(request());
    expect(acquire).not.toHaveBeenCalled();
  });

  it("frees the reservation when the call fails", async () => {
    vi.stubEnv("RAKAZO_LOCAL_TOKENS_PER_MINUTE", "123456");
    const slot = { settle: vi.fn(), release: vi.fn() };
    vi.spyOn(sharedTokenPacer, "acquire").mockResolvedValue({ slot, waitedMs: 0 });
    providerState.stream.mockImplementation(() =>
      stream(local, message(local, [], "error", "boom")),
    );
    await run(localRequest()).catch(() => undefined);
    expect(slot.release).toHaveBeenCalled();
    expect(slot.settle).not.toHaveBeenCalled();
  });
});

describe("Pi runtime empty replies", () => {
  const providers = (): string[] =>
    providerState.stream.mock.calls.map(
      ([target]) => (target as Model<"openai-completions">).provider,
    );
  const thinkingOnly: AssistantMessage["content"] = [
    { type: "thinking", thinking: "Considering the answer." },
  ];

  it("repeats an empty and a thinking-only reply on the same model with backoff", async () => {
    providerState.stream
      .mockImplementationOnce(() => stream(primary, message(primary, [], "stop")))
      .mockImplementationOnce(() => stream(primary, message(primary, thinkingOnly, "stop")))
      .mockImplementation(() =>
        stream(primary, message(primary, [{ type: "text", text: "Recovered." }], "stop")),
      );
    const appendMessage = vi.fn(async (_entry: AgentMessage) => undefined);
    vi.spyOn(PiJsonlSessionRecorder.prototype, "start").mockResolvedValue({ appendMessage });

    const events = await run(
      request(),
      [],
      new PiAgentRuntime({ sessionRoot: "fixture-sessions" }),
    );

    expect(providers()).toEqual([primary.provider, primary.provider, primary.provider]);
    expect(providerState.delay.mock.calls.map(([delay]) => delay)).toEqual([2_000, 8_000]);
    expect(events.filter((event) => event.type === "progress" && event.modelRetry)).toMatchObject([
      { text: expect.stringMatching(/.+/) },
      { text: "" },
    ]);
    expect(events.filter((event) => event.type === "text")).toEqual([
      { type: "text", text: "Recovered." },
    ]);
    expect(events.at(-1)).toEqual({ type: "done", text: "Recovered." });
    // The empty attempts and their thinking never reach the transcript.
    expect(appendMessage.mock.calls.filter(([entry]) => entry.role === "assistant")).toEqual([
      [expect.objectContaining({ content: [{ type: "text", text: "Recovered." }] })],
    ]);
  });

  /** Streams `chunks` as text deltas, the way providers send a reply. */
  const streamedText = (target: Model<"openai-completions">, chunks: string[]) => {
    const final = message(target, [{ type: "text", text: chunks.join("") }], "stop");
    const result = new AssistantMessageEventStream();
    result.push({ type: "start", partial: { ...final, content: [] } });
    result.push({
      type: "text_start",
      contentIndex: 0,
      partial: { ...final, content: [{ type: "text", text: "" }] },
    });
    let text = "";
    for (const delta of chunks) {
      text += delta;
      result.push({
        type: "text_delta",
        contentIndex: 0,
        delta,
        partial: { ...final, content: [{ type: "text", text }] },
      });
    }
    result.push({ type: "text_end", contentIndex: 0, content: text, partial: final });
    result.push({ type: "done", reason: "stop", message: final });
    result.end(final);
    return result;
  };

  it.each(["Checking.", "Checking.\n", "~~~xml\nexample\n~~~~\nChecking."])(
    "recovers a streamed DSML call after %j",
    async (narration) => {
      const input = request();
      providerState.stream
        .mockImplementationOnce(() =>
          streamedText(primary, [
            narration,
            "<",
            "｜DS",
            "ML｜",
            'calls>\n<｜DSML｜invoke name="write_effect">hidden',
          ]),
        )
        .mockImplementationOnce(() =>
          stream(
            primary,
            message(
              primary,
              [
                {
                  type: "toolCall",
                  id: "real",
                  name: "write_effect",
                  arguments: { value: "once" },
                },
              ],
              "toolUse",
            ),
          ),
        )
        .mockImplementation(() => streamedText(primary, ["Done."]));

      const events = await run(input);
      expect(events.at(-1)).toEqual({ type: "done", text: `${narration}Done.` });
      expect(
        events
          .filter((event) => event.type === "text")
          .map((event) => event.text)
          .join(""),
      ).toBe(`${narration}Done.`);
      expect(JSON.stringify(providerState.stream.mock.calls[1]?.[1].messages)).not.toContain(
        "hidden",
      );
      expect(input.executeTool).toHaveBeenCalledTimes(1);
    },
  );

  it("fails a recovered DSML call whose continuation never answers", async () => {
    providerState.stream
      .mockImplementationOnce(() =>
        streamedText(primary, ["Checking.", "<|DSML|calls>\n<|DSML|invoke>hidden"]),
      )
      .mockImplementation(() => stream(primary, message(primary, [], "stop")));

    await expect(run(request())).rejects.toThrow(MISSING_TOOL_FINAL_RESPONSE_ERROR);
  });

  it("bounds retries for DSML returned only in the final message", async () => {
    providerState.stream.mockImplementation(() =>
      stream(
        primary,
        message(
          primary,
          [{ type: "text", text: "Checking.< | DSML | function_calls>hidden" }],
          "stop",
        ),
      ),
    );
    await expect(run(request())).rejects.toThrow("Tool call validation failed");
    expect(providerState.stream).toHaveBeenCalledTimes(2);
  });

  it.each(["```", "````", "~~~~"])("preserves DSML inside %s fences", async (fence) => {
    const inner = fence.length > 3 ? `${fence.slice(1)}\n` : "";
    const example = `${fence}xml\n${inner}<|DSML|calls>\n</|DSML|calls>\n${fence}`;
    providerState.stream.mockImplementation(() => streamedText(primary, [...example]));
    expect((await run(request())).at(-1)).toEqual({ type: "done", text: example });
  });

  it.each([
    "1. Example\n\n    ~~~xml\n    <|DSML|calls>\n    ~~~\n",
    "```text\n    ```\n<|DSML|calls>\n```\n",
    "1. Example\n\n    ~~~xml\n       ~~~\n    <|DSML|calls>\n    ~~~\n",
  ])("preserves indented fence content and recovers the following call in %j", async (example) => {
    providerState.stream
      .mockImplementationOnce(() => streamedText(primary, [...example, "<|DSML|calls>hidden"]))
      .mockImplementation(() => streamedText(primary, ["Done."]));
    const events = await run(request());
    expect(events.at(-1)).toEqual({ type: "done", text: `${example}Done.` });
    expect(providerState.stream).toHaveBeenCalledTimes(2);
  });

  it("releases a split tag that turns out to be ordinary text", async () => {
    providerState.stream.mockImplementation(() => streamedText(primary, ["<", "div>ok</div>"]));
    expect((await run(request())).at(-1)).toEqual({ type: "done", text: "<div>ok</div>" });
  });

  it("repeats a whitespace-only reply, streamed or only in the final message", async () => {
    providerState.stream
      .mockImplementationOnce(() => streamedText(primary, ["\n", "  \n"]))
      .mockImplementationOnce(() =>
        stream(primary, message(primary, [{ type: "text", text: " \n\t" }], "stop")),
      )
      .mockImplementation(() => streamedText(primary, ["Recovered."]));

    const events = await run(request());

    expect(providerState.stream).toHaveBeenCalledTimes(3);
    expect(events.filter((event) => event.type === "text")).toEqual([
      { type: "text", text: "Recovered." },
    ]);
    expect(events.at(-1)).toEqual({ type: "done", text: "Recovered." });
  });

  it("keeps the retry line while the next attempt has only buffered whitespace", async () => {
    vi.useFakeTimers();
    const pending = new AssistantMessageEventStream();
    providerState.stream
      .mockImplementationOnce(() => stream(primary, message(primary, [], "stop")))
      .mockImplementation(() => pending);
    const events: AgentRuntimeEvent[] = [];
    const result = run(request(), events);
    const partial = message(primary, [{ type: "text", text: " " }], "stop");
    pending.push({ type: "text_delta", contentIndex: 0, delta: " ", partial });
    await vi.advanceTimersByTimeAsync(0);
    expect(providerState.stream).toHaveBeenCalledTimes(2);
    const updates = () => events.filter((event) => event.type === "progress" && event.modelRetry);
    expect(updates()).toMatchObject([{ text: expect.stringMatching(/.+/) }]);
    const final = message(primary, [{ type: "text", text: " Done." }], "stop");
    pending.push({ type: "done", reason: "stop", message: final });
    pending.end(final);
    await result;
    expect(updates().at(-1)).toMatchObject({ text: "" });
  });

  it("sends held-back whitespace once when real text follows it", async () => {
    providerState.stream.mockImplementation(() => streamedText(primary, ["\n\n", "Hello."]));

    const events = await run(request());

    expect(providerState.stream).toHaveBeenCalledOnce();
    expect(events.flatMap((event) => (event.type === "text" ? [event.text] : [])).join("")).toBe(
      "\n\nHello.",
    );
    expect(events.at(-1)).toEqual({ type: "done", text: "\n\nHello." });
  });

  it("moves to the backup once the same-model repeats are empty too", async () => {
    providerState.stream.mockImplementation((target: Model<"openai-completions">) =>
      target.provider === primary.provider
        ? stream(target, message(target, thinkingOnly, "stop"))
        : stream(target, message(target, [{ type: "text", text: "from backup" }], "stop")),
    );

    const events = await run(
      request([{ provider: backupA.provider, id: backupA.id, apiKey: "fake-backup-a" }]),
    );

    expect(providers()).toEqual([
      primary.provider,
      primary.provider,
      primary.provider,
      backupA.provider,
    ]);
    expect(events.at(-1)).toEqual({ type: "done", text: "from backup" });
  });

  it("reports empty replies alongside the last backup's credit failure", async () => {
    const credit = "Your credit balance is too low to access the Anthropic API";
    providerState.stream.mockImplementation((target: Model<"openai-completions">) =>
      target.provider === backupB.provider
        ? stream(target, message(target, [], "error", credit))
        : stream(target, message(target, thinkingOnly, "stop")),
    );
    const failure = await run(
      request([backupA, backupB].map(({ provider, id }) => ({ provider, id, apiKey: "fake-key" }))),
    ).catch((error: Error) => error);
    expect(failure).toMatchObject({ name: "ModelAccountError" });
    const { details, kind } = normalizeRunError((failure as Error).message);
    expect(kind).toBe("output");
    expect(details.split("\n")).toEqual([
      `Provider returned an empty response (${primary.provider} ${primary.id})`,
      `${backupA.provider} ${backupA.id}: Provider returned an empty response`,
      `${backupB.provider} ${backupB.id}: ${credit}`,
    ]);
  });

  it("shows the empty-response text only after every attempt is empty", async () => {
    providerState.stream.mockImplementation((target: Model<"openai-completions">) =>
      stream(target, message(target, [], "stop")),
    );

    const events = await run(
      request([{ provider: backupA.provider, id: backupA.id, apiKey: "fake-backup-a" }]),
    );

    expect(providers()).toEqual([
      primary.provider,
      primary.provider,
      primary.provider,
      backupA.provider,
      backupA.provider,
      backupA.provider,
    ]);
    expect(events.at(-1)).toEqual({ type: "done", text: "No response. Try again." });
  });

  it("does not repeat an empty reply in a run allowed to stay silent", async () => {
    providerState.stream.mockImplementation(() => stream(primary, message(primary, [], "stop")));
    const input = { ...request(), allowSilentEmpty: true };

    const events = await run(input);

    expect(providerState.stream).toHaveBeenCalledOnce();
    expect(events.at(-1)).toEqual({ type: "done" });
  });

  it("leaves an empty reply after tool work to the runtime's own follow-up", async () => {
    let calls = 0;
    providerState.stream.mockImplementation(() => {
      calls += 1;
      if (calls === 1)
        return stream(
          primary,
          message(
            primary,
            [{ type: "toolCall", id: "call", name: "write_effect", arguments: { value: "one" } }],
            "toolUse",
          ),
        );
      return stream(
        primary,
        message(primary, calls === 2 ? [] : [{ type: "text", text: "Done." }], "stop"),
      );
    });

    const events = await run(request());

    // The empty reply after the tool result is followed up with a prompt, not repeated as is.
    expect(providerState.stream).toHaveBeenCalledTimes(3);
    expect(providerState.delay).not.toHaveBeenCalled();
    expect(events.at(-1)).toEqual({ type: "done", text: "Done." });
  });

  it("keeps a discarded call's thinking out of a cancellation during the backoff", async () => {
    const controller = new AbortController();
    providerState.delay.mockImplementation(async () => controller.abort());
    providerState.stream.mockImplementation(() => {
      const final = message(primary, thinkingOnly, "stop");
      const result = new AssistantMessageEventStream();
      result.push({ type: "start", partial: { ...final, content: [] } });
      result.push({ type: "thinking_start", contentIndex: 0, partial: final });
      result.push({
        type: "thinking_delta",
        contentIndex: 0,
        delta: "Considering the answer.",
        partial: final,
      });
      result.push({
        type: "thinking_end",
        contentIndex: 0,
        content: "Considering the answer.",
        partial: final,
      });
      result.push({ type: "done", reason: "stop", message: final });
      result.end(final);
      return result;
    });
    const appendMessage = vi.fn(async (_entry: AgentMessage) => undefined);
    vi.spyOn(PiJsonlSessionRecorder.prototype, "start").mockResolvedValue({ appendMessage });
    const consume = async () => {
      for await (const _event of new PiAgentRuntime({ sessionRoot: "fixture-sessions" }).run(
        request(),
        {
          operationId: "operation",
          traceId: "trace",
          spaceId: "space",
          userId: "user",
          signal: controller.signal,
        },
      )) {
        /* Consume the run. */
      }
    };

    await consume().catch(() => undefined);

    expect(providerState.delay).toHaveBeenCalledOnce();
    const assistants = appendMessage.mock.calls
      .map(([entry]) => entry)
      .filter((entry) => entry.role === "assistant");
    expect(assistants.length).toBeGreaterThan(0);
    expect(JSON.stringify(assistants)).not.toContain("Considering the answer.");
  });

  it("stops repeating when the run is cancelled during the backoff", async () => {
    const controller = new AbortController();
    providerState.delay.mockImplementation(async () => controller.abort());
    providerState.stream.mockImplementation(() => stream(primary, message(primary, [], "stop")));
    const events: AgentRuntimeEvent[] = [];
    const consume = async () => {
      for await (const event of new PiAgentRuntime().run(request(), {
        operationId: "operation",
        traceId: "trace",
        spaceId: "space",
        userId: "user",
        signal: controller.signal,
      })) {
        events.push(event);
      }
    };

    await consume().catch(() => undefined);

    expect(providerState.stream).toHaveBeenCalledOnce();
    expect(providerState.delay).toHaveBeenCalledOnce();
    expect(events).not.toContainEqual({ type: "text", text: "No response. Try again." });
  });
});

describe("Pi runtime tool call ids", () => {
  it("keeps results paired when a provider repeats or omits tool call ids", async () => {
    const calls = (ids: string[]) =>
      ids.map((id, index) => ({
        type: "toolCall" as const,
        id,
        name: "write_effect",
        arguments: { value: `${id}-${index}` },
      }));
    providerState.stream
      .mockImplementationOnce(() =>
        stream(primary, message(primary, calls(["call_0", "call_1"]), "toolUse")),
      )
      .mockImplementationOnce(() =>
        stream(primary, message(primary, calls(["call_0", "", ""]), "toolUse")),
      )
      .mockImplementation(() =>
        stream(primary, message(primary, [{ type: "text", text: "Done." }], "stop")),
      );

    const events = await run(request());

    expect(events.at(-1)).toEqual({ type: "done", text: "Done." });
    const last = providerState.stream.mock.calls.at(-1)![1] as Context;
    const callIds = last.messages.flatMap((entry) =>
      entry.role === "assistant"
        ? entry.content.flatMap((part) => (part.type === "toolCall" ? [part.id] : []))
        : [],
    );
    expect(callIds).toEqual(["call_0", "call_1", "call_0_1", "call_2", "call_3"]);
    expect(
      last.messages.flatMap((entry) => (entry.role === "toolResult" ? [entry.toolCallId] : [])),
    ).toEqual(callIds);
  });
});
