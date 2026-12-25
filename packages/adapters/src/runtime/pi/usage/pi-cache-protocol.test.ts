import type { Api, Model, ProviderStreams } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { describe, expect, it, vi } from "vitest";
import { shouldUseLongRoutineCache } from "../../../runs/turn/run-model-turn.js";
import {
  downgradeTrailingLongCacheTtl,
  effectivePiCacheRetention,
  markBeforePrompt,
  markStaticSystemPrefix,
  observedCacheWindowMs,
  requestedPiCacheWriteRetention,
  resolvePiCacheRetention,
  turnRetentionMs,
} from "./pi-cache-retention.js";
import { observedPiStream } from "./pi-usage.js";

const model: Model<Api> = {
  provider: "fixture",
  id: "fixture",
  name: "Fixture",
  api: "openai-responses",
  baseUrl: "https://model.example.test/v1",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 8192,
  maxTokens: 256,
};

async function outgoing(
  api: ProviderStreams,
  configured: Model<Api>,
  retention: "none" | "short" | "long" | undefined,
  guarded = false,
) {
  let payload: Record<string, unknown> = {};
  const streamSimple = guarded
    ? (
        m: Parameters<typeof api.streamSimple>[0],
        ctx: Parameters<typeof api.streamSimple>[1],
        opts: Parameters<typeof api.streamSimple>[2],
      ) =>
        observedPiStream(
          { streamSimple: api.streamSimple } as unknown as Parameters<typeof observedPiStream>[0],
          m,
          ctx,
          opts,
          () => {},
        )
    : api.streamSimple;
  const stream = await streamSimple(
    configured,
    {
      systemPrompt: "Stable guidance",
      messages: [{ role: "user", content: "Hello", timestamp: 0 }],
    } as unknown as Parameters<typeof streamSimple>[1],
    {
      apiKey: "fake-fixture-key",
      sessionId: "fixture-session",
      cacheRetention: retention,
      fetch: async (_input, init) => {
        payload = JSON.parse(String(init?.body));
        if (configured.api === "anthropic-messages") {
          const events = [
            {
              type: "message_start",
              message: {
                id: "fixture",
                type: "message",
                role: "assistant",
                model: "fixture",
                content: [],
                stop_reason: null,
                usage: {
                  input_tokens: 1,
                  output_tokens: 0,
                  cache_read_input_tokens: 0,
                  cache_creation_input_tokens: 0,
                },
              },
            },
            {
              type: "message_delta",
              delta: { stop_reason: "end_turn" },
              usage: { output_tokens: 0 },
            },
            { type: "message_stop" },
          ];
          return new Response(
            events
              .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
              .join(""),
            {
              headers: { "content-type": "text/event-stream" },
            },
          );
        }
        const response =
          configured.api === "openai-completions"
            ? {
                id: "fixture",
                choices: [
                  {
                    index: 0,
                    delta: { role: "assistant", content: "Done" },
                    finish_reason: "stop",
                  },
                ],
              }
            : {
                type: "response.completed",
                response: {
                  id: "fixture",
                  status: "completed",
                  output: [],
                  usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
                },
              };
        return new Response(`data: ${JSON.stringify(response)}\n\ndata: [DONE]\n\n`, {
          headers: { "content-type": "text/event-stream" },
        });
      },
    },
  );
  for await (const _event of stream) {
  }
  expect((await stream.result()).stopReason).not.toBe("error");
  return payload;
}

describe("installed Pi cache protocol controls", () => {
  it.each(["none", "long"] as const)(
    "rejects unsupported generic Chat %s before reservation or HTTP",
    async (cacheRetention) => {
      const fetcher = vi.fn();
      const beforeCall = vi.fn(() => "reservation");
      const events = vi.fn();
      const models = {
        streamSimple: openAICompletionsApi().streamSimple,
      } as unknown as Parameters<typeof observedPiStream>[0];
      const stream = await observedPiStream(
        models,
        { ...model, api: "openai-completions" },
        { messages: [] },
        { apiKey: "fake-fixture-key", cacheRetention, fetch: fetcher },
        events,
        { beforeCall, afterCall: vi.fn() },
      );
      for await (const _event of stream) {
      }
      expect((await stream.result()).errorMessage).toContain("Omit retentionMode");
      expect(fetcher).not.toHaveBeenCalled();
      expect(beforeCall).not.toHaveBeenCalled();
      expect(events).not.toHaveBeenCalled();
    },
  );
  it("keeps generic connection defaults authoritative when the SDK environment requests long retention", async () => {
    vi.stubEnv("PI_CACHE_RETENTION", "long");
    try {
      const anthropic = { ...model, api: "anthropic-messages" as const };
      // Installed SDK behavior proves the hidden default would request an unpriced one-hour bucket.
      expect(
        JSON.stringify(await outgoing(anthropicMessagesApi(), anthropic, undefined)),
      ).toContain('"ttl":"1h"');
      const safe = JSON.stringify(
        await outgoing(anthropicMessagesApi(), anthropic, undefined, true),
      );
      expect(safe).toContain('"cache_control":{"type":"ephemeral"}');
      expect(safe).not.toContain('"ttl":"1h"');
      const chat = {
        ...model,
        api: "openai-completions" as const,
        compat: { cacheControlFormat: "anthropic" as const },
      };
      expect(JSON.stringify(await outgoing(openAICompletionsApi(), chat, undefined))).toContain(
        '"ttl":"1h"',
      );
      expect(
        JSON.stringify(await outgoing(openAICompletionsApi(), chat, undefined, true)),
      ).not.toContain('"ttl":"1h"');
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("requires a one-hour bucket only for explicit Anthropic marker controls", () => {
    expect(requestedPiCacheWriteRetention({ ...model, api: "anthropic-messages" }, "long")).toBe(
      "1h",
    );
    expect(
      requestedPiCacheWriteRetention(
        {
          ...model,
          api: "openai-completions",
          compat: { cacheControlFormat: "anthropic" },
        },
        "long",
      ),
    ).toBe("1h");
    expect(requestedPiCacheWriteRetention(model, "long")).toBeUndefined();
    expect(
      requestedPiCacheWriteRetention({ ...model, api: "anthropic-messages" }, undefined),
    ).toBeUndefined();
    expect(
      requestedPiCacheWriteRetention({ ...model, api: "anthropic-messages" }, "short"),
    ).toBeUndefined();
  });
  it("accepts audited controls and leaves omitted capabilities on the adapter default", () => {
    expect(resolvePiCacheRetention(model, undefined)).toBe("short");
    expect(resolvePiCacheRetention({ ...model, api: "openai-completions" }, "short")).toBe("short");
    expect(
      resolvePiCacheRetention(
        { ...model, compat: { supportsExplicitPromptCacheMode: true } },
        "none",
      ),
    ).toBe("none");
    expect(
      resolvePiCacheRetention({ ...model, compat: { supportsLongCacheRetention: true } }, "long"),
    ).toBe("long");
    expect(resolvePiCacheRetention({ ...model, api: "anthropic-messages" }, "long")).toBe("long");
    expect(() =>
      resolvePiCacheRetention(
        {
          ...model,
          api: "openai-completions",
          compat: {
            supportsLongCacheRetention: true,
            supportsExplicitPromptCacheMode: true,
          },
        },
        "long",
      ),
    ).toThrow("Unsupported");
    expect(() =>
      resolvePiCacheRetention(
        {
          ...model,
          api: "anthropic-messages",
          compat: { supportsLongCacheRetention: false },
        },
        "long",
      ),
    ).toThrow("Unsupported");
  });
  it("predicts only known cache windows, giving connection settings priority", () => {
    const anthropic = { ...model, api: "anthropic-messages" as const };
    const explicit = { ...model, compat: { supportsExplicitPromptCacheMode: true } };
    expect(turnRetentionMs(anthropic)).toBe(300_000);
    expect(turnRetentionMs(anthropic, { scope: "connection", retentionMode: "long" })).toBe(
      3_600_000,
    );
    expect(turnRetentionMs(explicit)).toBe(1_800_000);
    expect(turnRetentionMs(model)).toBeUndefined();
    expect(turnRetentionMs(explicit, { scope: "connection", retentionMs: 9000 })).toBe(9000);
    expect(
      turnRetentionMs(explicit, { scope: "connection", retentionMode: "none", retentionMs: 9000 }),
    ).toBe(0);
  });

  it.each([
    ["deepseek", "openai-completions", "deepseek-flash", 60],
    ["openai", "openai-responses", "gpt-6-luna", 10],
    ["openai-codex", "openai-codex-responses", "gpt-6-sol", 30],
    ["custom-provider", "openai-codex-responses", "gpt-6-sol", 5],
    ["openrouter", "openai-completions", "openai/gpt-6-luna", 10],
    ["openrouter", "openai-completions", "deepseek/deepseek-v4.1-flash", 30],
    ["openrouter", "openai-completions", "anthropic/claude-haiku-5.5", 5],
    ["openrouter", "openai-completions", "other/deepseek-copy", 5],
    ["openai-compatible", "openai-responses", "relace/deepseek-v4-1-flash", 30],
    ["openai-compatible", "openai-responses", "deepseek-v4-1-flash", 30],
    ["openai-compatible", "openai-responses", "gpt-6-luna", 10],
    ["openai-compatible", "openai-responses", "unknown", 5],
  ] as const)("estimates observed reuse on %s (%s) for %s", (provider, api, id, minutes) => {
    const route = { ...model, provider, api, id, baseUrl: "https://api.concentrate.ai/v1" };
    expect(observedCacheWindowMs(route)).toBe(minutes * 60_000);
    expect(turnRetentionMs(route)).toBeUndefined();
    if (provider === "openai-compatible")
      expect(observedCacheWindowMs({ ...route, baseUrl: model.baseUrl })).toBe(300_000);
  });

  it("omits Anthropic cache markers for none and requests one hour for long", async () => {
    const anthropic = { ...model, api: "anthropic-messages" as const };
    expect(JSON.stringify(await outgoing(anthropicMessagesApi(), anthropic, "none"))).not.toContain(
      "cache_control",
    );
    expect(JSON.stringify(await outgoing(anthropicMessagesApi(), anthropic, "long"))).toContain(
      '"cache_control":{"type":"ephemeral","ttl":"1h"}',
    );
  });
  it("uses the explicit-mode and 30-minute fields only with the Responses capability", async () => {
    const modern = {
      ...model,
      compat: {
        supportsExplicitPromptCacheMode: true,
        supportsLongCacheRetention: true,
      },
    };
    expect(await outgoing(openAIResponsesApi(), modern, "none")).toMatchObject({
      prompt_cache_options: { mode: "explicit" },
    });
    const long = await outgoing(openAIResponsesApi(), modern, "long");
    expect(long).toMatchObject({ prompt_cache_options: { ttl: "30m" } });
    expect(long).not.toHaveProperty("prompt_cache_retention");
  });
  it("shows that legacy Responses none has no disabling field and long means 24 hours", async () => {
    const legacy = { ...model, compat: { supportsLongCacheRetention: true } };
    const none = await outgoing(openAIResponsesApi(), legacy, "none");
    expect(none).not.toHaveProperty("prompt_cache_options");
    expect(none).not.toHaveProperty("prompt_cache_key");
    expect(await outgoing(openAIResponsesApi(), legacy, "long")).toMatchObject({
      prompt_cache_retention: "24h",
    });
  });
  it("shows that Chat Completions cannot translate the newer explicit-mode capability", async () => {
    const chat = {
      ...model,
      api: "openai-completions" as const,
      compat: {
        supportsExplicitPromptCacheMode: true,
        supportsLongCacheRetention: true,
      },
    };
    const none = await outgoing(openAICompletionsApi(), chat, "none");
    expect(none).not.toHaveProperty("prompt_cache_options");
    const long = await outgoing(openAICompletionsApi(), chat, "long");
    expect(long).toMatchObject({ prompt_cache_retention: "24h" });
    expect(long).not.toHaveProperty("prompt_cache_options");
  });
});

it("uses only a spare explicit marker with the configured TTL before a trailing effort setting", () => {
  const text = { type: "text", text: "Example" };
  const marked = { ...text, cache_control: { type: "ephemeral", ttl: "1h" } };
  const assistant = { role: "assistant", content: [text] };
  const user = { role: "user", content: [marked] };
  const effort = { role: "system", content: [], output_config: { effort: "medium" } };
  const body = { tools: [marked], system: [marked], messages: [assistant, user, effort] };
  expect(markBeforePrompt(body)).toEqual({
    ...body,
    messages: [{ ...assistant, content: [marked] }, user, effort],
  });
  expect(assistant.content[0]).not.toHaveProperty("cache_control");
  // Consecutive user messages (e.g. quiet bot_message replies) also get a pre-prompt breakpoint.
  const priorUserString = { role: "user", content: "Earlier peer update" };
  expect(
    markBeforePrompt({
      tools: [marked],
      system: [marked],
      messages: [priorUserString, user],
    }),
  ).toEqual({
    tools: [marked],
    system: [marked],
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "Earlier peer update", cache_control: marked.cache_control },
        ],
      },
      user,
    ],
  });
  const priorUserBlocks = { role: "user", content: [text] };
  expect(
    markBeforePrompt({
      tools: [marked],
      system: [marked],
      messages: [priorUserBlocks, user],
    }),
  ).toEqual({
    tools: [marked],
    system: [marked],
    messages: [{ role: "user", content: [marked] }, user],
  });
  for (const unchanged of [
    { ...body, system: [marked, marked] },
    { ...body, cache_control: marked.cache_control },
    { messages: [assistant, { role: "user", content: [text] }] },
    { messages: [assistant, { role: "user", content: [{ ...marked, type: "tool_result" }] }] },
    { messages: [{ role: "assistant", content: [{ type: "thinking" }] }, user] },
    { messages: [{ role: "user", content: "" }, user] },
  ])
    expect(markBeforePrompt(unchanged)).toBe(unchanged);
});

it("splits the shared static system prefix with a cache breakpoint while respecting the 4-marker limit", () => {
  const shared = "Shared platform rules";
  const scoped = "\n\nBot: Ada";
  const marker = { type: "ephemeral" };
  const fullSystem = { type: "text", text: `${shared}${scoped}`, cache_control: marker };
  const markedTool = { name: "shell", cache_control: marker };
  const markedUser = {
    role: "user",
    content: [{ type: "text", text: "Hi", cache_control: marker }],
  };
  const markedAssistant = {
    role: "assistant",
    content: [{ type: "text", text: "Hello", cache_control: marker }],
  };

  // Turn 1 (3 markers used): both shared prefix and per-bot tail keep markers (total 4).
  const firstTurn = { tools: [markedTool], system: [fullSystem], messages: [markedUser] };
  expect(markStaticSystemPrefix(firstTurn, shared.length)).toEqual({
    ...firstTurn,
    system: [
      { type: "text", text: shared, cache_control: marker },
      { type: "text", text: scoped, cache_control: marker },
    ],
  });

  // Turn 2+ (4 markers used after markBeforePrompt): shared prefix gets the marker, tail omits it (total 4).
  const laterTurn = {
    tools: [markedTool],
    system: [fullSystem],
    messages: [markedAssistant, markedUser],
  };
  expect(markStaticSystemPrefix(laterTurn, shared.length)).toEqual({
    ...laterTurn,
    system: [
      { type: "text", text: shared, cache_control: marker },
      { type: "text", text: scoped },
    ],
  });

  // OpenAI Chat Completions with Anthropic cache_control markers (e.g. OpenRouter/Concentrate).
  const chatBody = {
    tools: [markedTool],
    messages: [{ role: "system", content: [fullSystem] }, markedUser],
  };
  expect(markStaticSystemPrefix(chatBody, shared.length)).toEqual({
    ...chatBody,
    messages: [
      {
        role: "system",
        content: [
          { type: "text", text: shared, cache_control: marker },
          { type: "text", text: scoped, cache_control: marker },
        ],
      },
      markedUser,
    ],
  });

  // No-op when staticLength is absent/invalid or top-level automatic caching is active.
  expect(markStaticSystemPrefix(firstTurn, undefined)).toBe(firstTurn);
  expect(markStaticSystemPrefix(firstTurn, 0)).toBe(firstTurn);
  expect(markStaticSystemPrefix(firstTurn, `${shared}${scoped}`.length)).toBe(firstTurn);
  const auto = { ...firstTurn, cache_control: marker };
  expect(markStaticSystemPrefix(auto, shared.length)).toBe(auto);
});

it("auto-selects 1h Anthropic retention only for 6-55m routines without overriding connection settings", () => {
  const now = new Date("2026-12-24T12:00:00Z");
  const at = (minutes: number) => new Date(now.getTime() + minutes * 60_000);
  expect(shouldUseLongRoutineCache("routine", at(5), now)).toBe(false);
  expect(shouldUseLongRoutineCache("routine", at(15), now)).toBe(true);
  expect(shouldUseLongRoutineCache("routine", at(55), now)).toBe(true);
  expect(shouldUseLongRoutineCache("routine", at(60), now)).toBe(false);
  expect(shouldUseLongRoutineCache("user", at(15), now)).toBe(false);
  expect(shouldUseLongRoutineCache("routine", null, now)).toBe(false);

  const anthropic = { ...model, api: "anthropic-messages" as const };
  const anthropicChat = {
    ...model,
    api: "openai-completions" as const,
    compat: { cacheControlFormat: "anthropic" as const },
  };
  expect(effectivePiCacheRetention(anthropic, undefined, true)).toBe("long");
  expect(effectivePiCacheRetention(anthropicChat, undefined, true)).toBe("long");
  expect(effectivePiCacheRetention(anthropic, "short", true)).toBe("short");
  expect(effectivePiCacheRetention(anthropic, "none", true)).toBe("none");
  expect(
    effectivePiCacheRetention(
      { ...anthropic, compat: { supportsLongCacheRetention: false } },
      undefined,
      true,
    ),
  ).toBeUndefined();
  expect(effectivePiCacheRetention(model, undefined, true)).toBeUndefined();
});

it("downgrades only the trailing message marker from 1h to 5m for auto-long routine caches", async () => {
  const longMarker = { type: "ephemeral", ttl: "1h" };
  const shortMarker = { type: "ephemeral" };
  const effort = { role: "system", content: [], output_config: { effort: "medium" } };

  // Call 1 with history: tools, system, and pre-prompt reply keep 1h; live prompt becomes 5m.
  const openingWithHistory = markBeforePrompt({
    tools: [{ name: "check", cache_control: longMarker }],
    system: [{ type: "text", text: "Shared\n\nBot", cache_control: longMarker }],
    messages: [
      { role: "assistant", content: [{ type: "text", text: "Prior routine reply" }] },
      { role: "user", content: [{ type: "text", text: "Run now", cache_control: longMarker }] },
      effort,
    ],
  });
  expect(downgradeTrailingLongCacheTtl(openingWithHistory)).toEqual({
    tools: [{ name: "check", cache_control: longMarker }],
    system: [{ type: "text", text: "Shared\n\nBot", cache_control: longMarker }],
    messages: [
      {
        role: "assistant",
        content: [{ type: "text", text: "Prior routine reply", cache_control: longMarker }],
      },
      { role: "user", content: [{ type: "text", text: "Run now", cache_control: shortMarker }] },
      effort,
    ],
  });

  // Call 2+ mid-turn tool result: system/tools keep 1h; tool_result becomes 5m.
  const midTurnToolResult = {
    tools: [{ name: "check", cache_control: longMarker }],
    system: [{ type: "text", text: "Shared\n\nBot", cache_control: longMarker }],
    messages: [
      { role: "user", content: [{ type: "text", text: "Run now" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "check", input: {} }] },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "t1", content: "ok", cache_control: longMarker },
        ],
      },
    ],
  };
  expect(downgradeTrailingLongCacheTtl(midTurnToolResult)).toEqual({
    ...midTurnToolResult,
    messages: [
      ...midTurnToolResult.messages.slice(0, 2),
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "t1", content: "ok", cache_control: shortMarker },
        ],
      },
    ],
  });

  // OpenAI Chat Completions with Anthropic markers: system keeps 1h, trailing tool becomes 5m.
  const chatTool = {
    tools: [{ type: "function", function: { name: "check" }, cache_control: longMarker }],
    messages: [
      { role: "system", content: [{ type: "text", text: "Rules", cache_control: longMarker }] },
      { role: "tool", content: [{ type: "text", text: "ok", cache_control: longMarker }] },
    ],
  };
  expect(downgradeTrailingLongCacheTtl(chatTool)).toEqual({
    ...chatTool,
    messages: [
      chatTool.messages[0],
      { role: "tool", content: [{ type: "text", text: "ok", cache_control: shortMarker }] },
    ],
  });

  // No-op when top-level automatic caching is active, only system exists, or already 5m.
  const auto = { ...midTurnToolResult, cache_control: longMarker };
  expect(downgradeTrailingLongCacheTtl(auto)).toBe(auto);
  const systemOnly = {
    messages: [
      { role: "system", content: [{ type: "text", text: "Rules", cache_control: longMarker }] },
    ],
  };
  expect(downgradeTrailingLongCacheTtl(systemOnly)).toBe(systemOnly);
  const alreadyShort = {
    messages: [
      { role: "user", content: [{ type: "text", text: "Hi", cache_control: shortMarker }] },
    ],
  };
  expect(downgradeTrailingLongCacheTtl(alreadyShort)).toBe(alreadyShort);

  // Wire check through observedPiStream + anthropicMessagesApi: shortTrailingCache downgrades
  // the trailing tool_result while keeping system and tools at 1h; explicit long keeps all 1h.
  const anthropic = {
    ...model,
    api: "anthropic-messages" as const,
    compat: { supportsLongCacheRetention: true, supportsCacheControlOnTools: true },
  };
  const runWire = async (shortTrailingCache: boolean) => {
    let payload: Record<string, unknown> = {};
    const api = anthropicMessagesApi();
    const stream = observedPiStream(
      { streamSimple: api.streamSimple } as unknown as Parameters<typeof observedPiStream>[0],
      anthropic,
      {
        messages: [
          {
            role: "system",
            content: "Stable routine guidance",
            toolsAdded: [
              {
                name: "check",
                description: "Check inbox",
                parameters: { type: "object", properties: {} },
              },
            ],
            timestamp: 0,
          },
          { role: "user", content: "Check inbox", timestamp: 0 },
          {
            role: "assistant",
            content: [{ type: "toolCall", id: "toolu_1", name: "check", arguments: {} }],
            api: "anthropic-messages",
            provider: "fixture",
            model: "fixture",
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "toolUse",
            timestamp: 1,
          },
          {
            role: "toolResult",
            toolCallId: "toolu_1",
            toolName: "check",
            content: [{ type: "text", text: "No new items" }],
            isError: false,
            timestamp: 2,
          },
        ],
      } as unknown as Parameters<typeof observedPiStream>[2],
      {
        apiKey: "fake-fixture-key",
        sessionId: "fixture-session",
        cacheRetention: "long",
        fetch: async (_input, init) => {
          payload = JSON.parse(String(init?.body));
          const events = [
            {
              type: "message_start",
              message: {
                id: "fixture",
                type: "message",
                role: "assistant",
                model: "fixture",
                content: [],
                stop_reason: null,
                usage: {
                  input_tokens: 1,
                  output_tokens: 0,
                  cache_read_input_tokens: 0,
                  cache_creation_input_tokens: 0,
                },
              },
            },
            {
              type: "message_delta",
              delta: { stop_reason: "end_turn" },
              usage: { output_tokens: 0 },
            },
            { type: "message_stop" },
          ];
          return new Response(
            events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
            { headers: { "content-type": "text/event-stream" } },
          );
        },
      },
      () => {},
      undefined,
      { operationKind: "answer" },
      { shortTrailingCache },
    );
    for await (const _event of stream) {
      /* drain */
    }
    expect((await stream.result()).stopReason).not.toBe("error");
    return payload;
  };

  const routineWire = await runWire(true);
  expect(routineWire.system).toEqual([
    { type: "text", text: "Stable routine guidance", cache_control: longMarker },
  ]);
  expect((routineWire.tools as Array<Record<string, unknown>>).at(-1)).toMatchObject({
    name: "check",
    cache_control: longMarker,
  });
  const routineLast = (routineWire.messages as Array<{ content: unknown[] }>).at(-1);
  expect(routineLast?.content.at(-1)).toMatchObject({
    type: "tool_result",
    cache_control: shortMarker,
  });
  expect(
    (routineLast?.content.at(-1) as { cache_control?: Record<string, unknown> })?.cache_control,
  ).not.toHaveProperty("ttl");

  const explicitLongWire = await runWire(false);
  const explicitLast = (explicitLongWire.messages as Array<{ content: unknown[] }>).at(-1);
  expect(explicitLast?.content.at(-1)).toMatchObject({
    type: "tool_result",
    cache_control: longMarker,
  });
});
