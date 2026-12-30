import { afterEach, describe, expect, it, vi } from "vitest";
import { testCompatibleModel, verifyModelServesAgents } from "./model-connect-check.js";

const apiKey = "fixture-api-key";

/** An accepted stream that never finishes: the check must stop at the first response. */
function acceptedStream(): typeof fetch {
  return vi.fn<typeof fetch>(async (_input, init) => {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            `data: ${JSON.stringify({
              id: "fixture",
              object: "chat.completion.chunk",
              choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
            })}\n\n`,
          ),
        );
        init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), {
          once: true,
        });
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  });
}

function rejection(status: number, body: unknown): typeof fetch {
  return vi.fn<typeof fetch>(async () => Response.json(body, { status }));
}

function requestBody(fetchImpl: typeof fetch): Record<string, unknown> {
  const init = vi.mocked(fetchImpl).mock.calls[0]?.[1];
  return JSON.parse(String(init?.body)) as Record<string, unknown>;
}

const compatible = {
  kind: "openai_compatible",
  baseUrl: "https://example.test/v1",
  apiKey,
} as const;

function streamReply(events: { type: string }[]): typeof fetch {
  const body = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
  return async () => new Response(body, { headers: { "content-type": "text/event-stream" } });
}

it("does not accept an unfinished Messages tool call from its partial arguments", async () => {
  const events = [
    { type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 1 } } },
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id: "x", name: "noop", input: {} },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: '{"value":"ok"' },
    },
    { type: "message_delta", delta: { stop_reason: "tool_use" } },
    { type: "message_stop" },
  ];
  const result = await testCompatibleModel(
    { ...compatible, apiProtocol: "anthropic-messages" },
    "fixture",
    { fetch: streamReply(events) },
  );
  expect(result).toBe("incomplete");
});

it.each([
  ["call_1", "ok", "completed", "tool"],
  [undefined, "ok", "completed", "reply"],
  ["call_1", "wrong", "completed", "reply"],
  ["call_1", "ok", "incomplete", "incomplete"],
] as const)(
  "checks the Responses call id (%s), arguments (%s) and finish (%s)",
  async (call_id, value, status, outcome) => {
    const item = {
      type: "function_call",
      id: "fc_1",
      call_id,
      name: "noop",
      arguments: JSON.stringify({ value }),
    };
    const events = [
      { type: "response.output_item.done", output_index: 0, item },
      { type: `response.${status}`, response: { status, output: [item] } },
    ];
    const result = await testCompatibleModel(
      { ...compatible, apiProtocol: "responses" },
      "fixture",
      { fetch: streamReply(events) },
    );
    expect(result).toBe(outcome);
  },
);

it.each([
  ["chat-completions", { reasoning_effort: "high" }],
  ["anthropic-messages", { max_tokens: 2048, thinking: { budget_tokens: 1024 } }],
] as const)(
  "bounds thinking and never retries a refused %s test",
  async (apiProtocol, expected) => {
    const send = rejection(429, { error: { message: "Busy" } });
    const result = await testCompatibleModel(
      {
        ...compatible,
        apiProtocol,
        listedModels: { fixture: { reasoning: true, thinkingLevels: ["high"] } },
      },
      "fixture",
      { fetch: send },
    );
    expect(result).toBe("rejected");
    expect(send).toHaveBeenCalledOnce();
    expect(requestBody(send)).toMatchObject(expected);
  },
);

describe("connect-time model check", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("accepts a model as soon as the provider starts answering a request with a tool", async () => {
    const fetchImpl = acceptedStream();
    await expect(
      verifyModelServesAgents(
        { provider: "groq", id: "openai/gpt-oss-120b", apiKey },
        { fetch: fetchImpl },
      ),
    ).resolves.toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(requestBody(fetchImpl)).toMatchObject({
      model: "openai/gpt-oss-120b",
      // Small output ceiling: providers reserve credit against it.
      max_completion_tokens: 1024,
      tools: [expect.objectContaining({ function: expect.objectContaining({ name: "noop" }) })],
    });
  });

  it.each([
    {
      name: "a request budget that cannot fit even the connection probe",
      config: { provider: "groq", id: "openai/gpt-oss-120b" },
      fetch: rejection(413, {
        code: "rate_limit_exceeded",
        type: "tokens",
        message: "Request too large on tokens per minute (TPM): Limit 100, Requested 200.",
      }),
      error: "This connection's request limit is too small.",
    },
    {
      name: "an unsupported model reported as a bad request",
      config: { provider: "groq", id: "openai/gpt-oss-120b" },
      fetch: rejection(400, { code: "400", message: "Unsupported model fixture-model" }),
      error: "can't run this model",
    },
    {
      name: "a free tier that only works inside its own app",
      config: { provider: "opencode", id: "big-pickle" },
      fetch: rejection(403, {
        type: "FreeTierError",
        message: "The free tier can only be used from within the provider's app.",
      }),
      error: "denied access to this model",
    },
    {
      name: "a retired model",
      config: { provider: "groq", id: "llama-3.1-8b-instant" },
      fetch: rejection(404, {
        error: {
          message:
            "The model `llama-3.1-8b-instant` does not exist or you do not have access to it.",
          type: "invalid_request_error",
          code: "model_not_found",
        },
      }),
      error: "can't run this model",
    },
    {
      name: "a model without tool support",
      config: { provider: "openrouter", id: "anthropic/claude-haiku-5.5" },
      fetch: rejection(404, {
        error: { message: "No endpoints found that support tool use.", code: 404 },
      }),
      error: "can't run this model",
    },
    {
      name: "a key without credit",
      config: { provider: "openrouter", id: "anthropic/claude-haiku-5.5" },
      fetch: rejection(402, {
        error: { message: "Insufficient credits. Add more using the billing page.", code: 402 },
      }),
      error: "credit",
    },
    {
      name: "an account out of quota",
      config: { provider: "openai", id: "gpt-6-luna" },
      fetch: rejection(429, {
        error: {
          message: "You exceeded your current quota, please check your plan and billing details.",
          type: "insufficient_quota",
          code: "insufficient_quota",
        },
      }),
      error: "credit",
    },
    {
      name: "an account whose credit balance is too low",
      config: { provider: "anthropic", id: "claude-haiku-5-5" },
      fetch: rejection(400, {
        type: "error",
        error: {
          type: "invalid_request_error",
          message: "Your credit balance is too low to access the API.",
        },
      }),
      error: "credit",
    },
    {
      name: "a team that has no credits yet",
      config: { provider: "xai", id: "grok-4.3" },
      fetch: rejection(403, {
        code: "The caller does not have permission to execute the specified operation",
        error: "Your newly created team doesn't have any credits or licenses yet.",
      }),
      error: "credit",
    },
    {
      name: "an account suspended for its balance",
      config: { provider: "moonshotai", id: "kimi-k2.6" },
      fetch: rejection(429, {
        error: {
          message: "Your account is not active, please check your account balance",
          type: "exceeded_current_quota_error",
        },
      }),
      error: "spending",
    },
    {
      name: "a rejected key",
      config: { provider: "groq", id: "openai/gpt-oss-120b" },
      fetch: rejection(401, {
        error: {
          message: "Invalid API Key",
          type: "invalid_request_error",
          code: "invalid_api_key",
        },
      }),
      error: "rejected the API key",
    },
  ])("refuses $name with the reason runs would show", async ({ config, fetch, error }) => {
    await expect(verifyModelServesAgents({ ...config, apiKey }, { fetch })).rejects.toThrow(error);
  });

  it.each([
    ["a rate limit", rejection(429, { error: { message: "Rate limit reached.", code: 429 } })],
    [
      "a concurrency limit",
      rejection(429, {
        error: { message: "Too many concurrent requests.", type: "exceeded_concurrent_quota" },
      }),
    ],
    ["an outage", rejection(503, { error: { message: "Service unavailable.", code: 503 } })],
    [
      "a provider that does not answer in time",
      vi.fn<typeof fetch>(async () => {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }),
    ],
    [
      "an unreachable provider",
      vi.fn<typeof fetch>(async () => {
        throw new TypeError("fetch failed");
      }),
    ],
  ])("lets %s through to the run", async (_, fetchImpl) => {
    await expect(
      verifyModelServesAgents(
        { provider: "groq", id: "openai/gpt-oss-120b", apiKey },
        { fetch: fetchImpl },
      ),
    ).resolves.toBeUndefined();
  });

  it("refuses a Google model the provider no longer serves to new keys", async () => {
    vi.stubGlobal(
      "fetch",
      rejection(404, {
        error: {
          code: 404,
          message: "This model models/gemini-2.5-flash is no longer available to new users.",
          status: "NOT_FOUND",
        },
      }),
    );
    await expect(
      verifyModelServesAgents({ provider: "google", id: "gemini-2.5-flash", apiKey }),
    ).rejects.toThrow("can't run this model");
  });

  it("uses a Google authorization key unchanged in the model check", async () => {
    const apiKey = "AQ.fixture-key";
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"OK"}]},"finishReason":"STOP"}]}\n\n',
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    vi.stubGlobal("fetch", fetchImpl);

    await verifyModelServesAgents({ provider: "google", id: "gemini-4-hydrogen", apiKey });

    expect(fetchImpl).toHaveBeenCalledOnce();
    const [input, init] = fetchImpl.mock.calls[0]!;
    const request = new Request(input, init);
    const url = new URL(request.url);
    expect(url.origin).toBe("https://generativelanguage.googleapis.com");
    expect(url.pathname).toBe("/v1beta/models/gemini-4-hydrogen:streamGenerateContent");
    expect(url.searchParams.has("key")).toBe(false);
    expect(request.headers.get("x-goog-api-key")).toBe(apiKey);
    expect(request.headers.has("authorization")).toBe(false);
  });

  it("skips a model the catalog cannot resolve", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    await verifyModelServesAgents(
      { provider: "anthropic", id: "fixture-unknown-model", apiKey },
      { fetch: fetchImpl },
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("stops when the connect request is cancelled", async () => {
    const caller = new AbortController();
    caller.abort(new Error("cancelled"));
    await expect(
      verifyModelServesAgents(
        { provider: "groq", id: "openai/gpt-oss-120b", apiKey },
        { fetch: acceptedStream(), signal: caller.signal },
      ),
    ).rejects.toThrow("cancelled");
  });
});
