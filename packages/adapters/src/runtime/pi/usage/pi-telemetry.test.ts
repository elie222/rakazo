import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { SpanStatusCode } from "@opentelemetry/api";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import { runWithLogContext } from "@rakazo/logging";
import { afterEach, describe, expect, it, vi } from "vitest";
import { internalAgentToolResult } from "../../../approvals/approval-effect.js";
import { MISSING_TOOL_FINAL_RESPONSE_ERROR, PiAgentRuntime } from "../pi-runtime.js";
import {
  recordPiTelemetryContent,
  shutdownPiTelemetry,
  withPiTelemetry,
  withPiTelemetrySpan,
} from "./pi-telemetry.js";
import { otelPiContext } from "./pi-telemetry-otel.js";
import { observedPiStream } from "./pi-usage.js";

const factory = vi.hoisted(() => vi.fn());
vi.mock("./pi-telemetry-otel.js", async (original) => ({
  ...(await original()),
  createPiTelemetryExporter: factory,
}));

const ids = { botId: "bot-fixture", runId: "run-fixture", routineId: "routine-fixture" };
function setup(captureContent = false) {
  const output = new InMemorySpanExporter();
  const provider = new TracerProvider({
    spanProcessors: [new SimpleSpanProcessor({ exporter: output })],
  });
  factory.mockReturnValue({
    context: otelPiContext(provider.getTracer("fixture"), captureContent),
    shutdown: () => provider.shutdown(),
  });
  vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector.example.test:4318");
  return { output, provider };
}

afterEach(async () => {
  await shutdownPiTelemetry();
  vi.unstubAllEnvs();
  factory.mockReset();
  vi.restoreAllMocks();
});

describe("Pi OpenTelemetry", () => {
  it("continues the request/job trace instead of starting an unrelated trace", async () => {
    const { output, provider } = setup();
    await runWithLogContext({ "trace.id": "a".repeat(32), "span.id": "b".repeat(16) }, () =>
      withPiTelemetry(ids, async () => undefined),
    );
    await provider.forceFlush();
    const [span] = output.getFinishedSpans();
    expect(span?.spanContext().traceId).toBe("a".repeat(32));
    expect(span?.parentSpanContext?.spanId).toBe("b".repeat(16));
  });

  it.each([undefined, "", "  "])(
    "does not initialize or create spans with endpoint %j",
    async (endpoint) => {
      vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", endpoint);
      vi.stubEnv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", endpoint);
      vi.stubEnv("OTEL_CAPTURE_CONTENT", "true");
      expect(
        await withPiTelemetry(ids, () =>
          withPiTelemetrySpan("pi.ai.request", {}, async (span) => {
            expect(span).toBeUndefined();
            return "unchanged";
          }),
        ),
      ).toBe("unchanged");
      expect(factory).not.toHaveBeenCalled();
    },
  );

  it("isolates concurrent runs, inherits ids and maps tokens and tool outcomes", async () => {
    const { output, provider } = setup();
    await Promise.all(
      ["first", "second"].map((runId) =>
        withPiTelemetry({ ...ids, runId }, () =>
          withPiTelemetrySpan("pi.agent.tool", { "pi.agent.tool.name": "helper" }, async (tool) => {
            await Promise.resolve();
            await withPiTelemetrySpan(
              "pi.ai.request",
              { "pi.ai.model": "fixture" },
              async (model) => {
                model?.setAttributes({
                  "pi.ai.usage.input_tokens": 12,
                  "pi.ai.usage.output_tokens": 3,
                });
              },
            );
            tool?.setAttributes({ "pi.agent.tool.success": true });
          }),
        ),
      ),
    );
    await provider.forceFlush();
    const spans = output.getFinishedSpans();
    expect(spans).toHaveLength(6);
    for (const runId of ["first", "second"]) {
      const run = spans.find(
        (s) => s.name === "rakazo.agent.run" && s.attributes["rakazo.run.id"] === runId,
      )!;
      const children = spans.filter(
        (s) => s.name !== run.name && s.attributes["rakazo.run.id"] === runId,
      );
      expect(children).toHaveLength(2);
      for (const span of children) {
        expect(span.spanContext().traceId).toBe(run.spanContext().traceId);
        expect(span.attributes).toMatchObject({
          "rakazo.bot.id": ids.botId,
          "rakazo.routine.id": ids.routineId,
        });
      }
      const tool = children.find((s) => s.name === "pi.agent.tool")!;
      const model = children.find((s) => s.name === "pi.ai.request")!;
      expect(model.parentSpanContext?.spanId).toBe(tool.spanContext().spanId);
      expect(model.attributes).toMatchObject({
        "pi.ai.usage.input_tokens": 12,
        "pi.ai.usage.output_tokens": 3,
      });
      expect(tool.attributes["pi.agent.tool.success"]).toBe(true);
    }
  });

  it.each([false, true])("filters content and unknown metadata (capture=%s)", async (capture) => {
    const { output, provider } = setup(capture);
    vi.stubEnv("OTEL_CAPTURE_CONTENT", String(capture));
    await withPiTelemetry(ids, () =>
      withPiTelemetrySpan(
        "pi.ai.request",
        {
          "pi.ai.prompt": "private prompt",
          authorization: "fake-private-key",
        },
        async (span) => {
          span?.setAttributes({
            "pi.ai.response": "private response",
            "pi.agent.tool.arguments": "private args",
          });
          span?.addEvent("fixture", {
            "pi.agent.tool.result": "private result",
            "unknown.content": "private",
          });
          recordPiTelemetryContent(span, "pi.ai.response", "private response");
          const circular: { self?: unknown } = {};
          circular.self = circular;
          expect(() =>
            recordPiTelemetryContent(span, "pi.agent.tool.result", circular),
          ).not.toThrow();
        },
      ),
    );
    await provider.forceFlush();
    const span = output.getFinishedSpans()[0]!;
    expect(span.attributes.authorization).toBeUndefined();
    expect(span.attributes["pi.ai.prompt"]).toBe(capture ? "private prompt" : undefined);
    expect(span.attributes["pi.ai.response"]).toBe(capture ? '"private response"' : undefined);
    expect(span.attributes["pi.agent.tool.arguments"]).toBe(capture ? "private args" : undefined);
    expect(span.events[0]?.attributes).toEqual(
      capture ? { "pi.agent.tool.result": "private result" } : {},
    );
  });

  it("redacts serialized tool fields, including repeated references and escaped keys", async () => {
    const { output, provider } = setup(true);
    vi.stubEnv("OTEL_CAPTURE_CONTENT", "true");
    const secret = 'fixture-"quoted"\\key';
    class Result {
      token = secret;
    }
    const result = new Result();
    const credential = JSON.stringify({ token: "fixture\ncredential" }, null, 2);
    const secrets = [secret, credential];
    await withPiTelemetry({ ...ids, secrets }, async (span) => {
      secrets.push("123456", "true", "null");
      recordPiTelemetryContent(span, "pi.agent.tool.result", {
        [secret]: [result, result],
        text: JSON.stringify(result),
        nested: JSON.stringify({ body: JSON.stringify(result) }),
        credentials: JSON.stringify({ [credential]: credential }),
        mixed: JSON.stringify({ code: 123456, body: JSON.stringify(result) }),
        custom: { toJSON: () => ({ code: 123456, count: 2 }) },
        flags: [true, false, null],
      });
    });
    await provider.forceFlush();
    const captured = output.getFinishedSpans()[0]!.attributes["pi.agent.tool.result"];
    expect(JSON.parse(String(captured))).toEqual({
      "[redacted]": [{ token: "[redacted]" }, { token: "[redacted]" }],
      text: JSON.stringify({ token: "[redacted]" }),
      nested: JSON.stringify({ body: JSON.stringify({ token: "[redacted]" }) }),
      credentials: JSON.stringify({ "[redacted]": "[redacted]" }),
      mixed: "[redacted]",
      custom: { code: "[redacted]", count: 2 },
      flags: ["[redacted]", false, "[redacted]"],
    });
  });

  it("keeps location-capable runs out of content capture without losing spans", async () => {
    const { output, provider } = setup(true);
    vi.stubEnv("OTEL_CAPTURE_CONTENT", "true");
    await withPiTelemetry({ ...ids, tools: [{ name: "get_current_location" }] }, async () => {
      for (const key of [
        "pi.agent.tool.result",
        "pi.ai.prompt",
        "pi.ai.response",
        "pi.agent.tool.arguments",
      ]) {
        await withPiTelemetrySpan("fixture", {}, async (span) => {
          recordPiTelemetryContent(span, key, { latitude: "45.500" });
        });
      }
    });
    await provider.forceFlush();
    const spans = output.getFinishedSpans();
    expect(spans).toHaveLength(5);
    expect(JSON.stringify(spans.map((span) => span.attributes))).not.toContain("45.500");
  });

  it("keeps a private model call out of sessions and captured content while counting usage", async () => {
    const { output, provider } = setup(true);
    vi.stubEnv("OTEL_CAPTURE_CONTENT", "true");
    const sessionRoot = await mkdtemp(join(tmpdir(), "pi-private-"));
    try {
      const frame = {
        id: "fixture",
        choices: [{ index: 0, delta: { content: "private draft" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      };
      let reject = false;
      const runtime = new PiAgentRuntime({
        sessionRoot,
        modelFetch: async () =>
          reject
            ? Response.json(
                { error: { message: "provider echoed private excerpt" } },
                { status: 400 },
              )
            : new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, {
                headers: { "content-type": "text/event-stream" },
              }),
      });
      const run = async () => {
        const events = [];
        for await (const event of runtime.run(
          {
            ...ids,
            threadId: "thread-fixture",
            privateContent: true,
            prompt: "private excerpt",
            instructions: "fixture",
            history: [],
            tools: [],
            model: {
              provider: "openai-compatible",
              id: "fixture",
              baseUrl: "http://127.0.0.1:9/v1",
              allowPrivateEndpoint: true,
              apiKey: "fake-fixture-key",
              maxTokens: 256,
              contextWindow: 4096,
            },
          },
          { userId: "fixture-user" },
        ))
          events.push(event);
        return events;
      };
      const events = await run();
      expect(events.at(-1)).toMatchObject({ type: "done", text: "private draft" });
      expect(events).toContainEqual(expect.objectContaining({ type: "usage" }));
      reject = true;
      await expect(run()).rejects.toThrow("Private model request failed.");
      await provider.forceFlush();
      const spans = output.getFinishedSpans();
      const request = spans.find((s) => s.name === "pi.ai.request")!;
      expect(request.attributes["pi.ai.usage.total_tokens"]).toBe(12);
      expect
        .soft(JSON.stringify(spans.map(({ attributes, events }) => ({ attributes, events }))))
        .not.toContain("private");
      expect(await readdir(sessionRoot)).toEqual([]);
    } finally {
      await rm(sessionRoot, { recursive: true, force: true });
    }
  });

  it("marks failures without exporting exception content and preserves the exception", async () => {
    const { output, provider } = setup();
    const error = new Error("private error with fake credential");
    await expect(
      withPiTelemetry(ids, async () => {
        throw error;
      }),
    ).rejects.toBe(error);
    await provider.forceFlush();
    const span = output.getFinishedSpans()[0]!;
    expect(span.status).toEqual({ code: SpanStatusCode.ERROR });
    expect(span.events).toEqual([]);
    expect(JSON.stringify(span.attributes)).not.toContain(error.message);
  });

  it("keeps runs working when optional SDK initialization fails", async () => {
    const { output } = setup();
    factory.mockImplementationOnce(() => {
      throw new Error("invalid exporter config");
    });
    expect(await withPiTelemetry(ids, async () => "done")).toBe("done");
    expect(await withPiTelemetry(ids, async () => "retry")).toBe("retry");
    expect(output.getFinishedSpans()).toHaveLength(1);
  });

  it("maps a real Pi model stream's usage without exporting prompt or response", async () => {
    const { output, provider } = setup();
    const model: Model<Api> = {
      provider: "openrouter",
      id: "fixture",
      api: "openai-completions",
      name: "fixture",
      baseUrl: "https://model.example.test/v1",
      reasoning: false,
      input: ["text"],
      cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 4096,
      maxTokens: 256,
    };
    await withPiTelemetry(ids, async () => {
      const stream = observedPiStream(
        builtinModels(),
        model,
        { messages: [{ role: "user", content: "private prompt", timestamp: 1 }] },
        {
          apiKey: "fake-fixture-key",
          fetch: async () =>
            new Response(
              `${[
                {
                  choices: [
                    { index: 0, delta: { content: "private response" }, finish_reason: null },
                  ],
                },
                {
                  choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
                  usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
                },
              ]
                .map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
                .join("")}data: [DONE]\n\n`,
              { headers: { "content-type": "text/event-stream" } },
            ),
        },
        () => {},
      );
      for await (const _event of stream) {
        /* Consume synthetic SSE through Pi. */
      }
    });
    await provider.forceFlush();
    const span = output.getFinishedSpans().find((s) => s.name === "pi.ai.request")!;
    expect(span.attributes).toMatchObject({
      "pi.ai.model": "fixture",
      "pi.ai.usage.input_tokens": 10,
      "pi.ai.usage.output_tokens": 2,
      "pi.ai.usage.total_tokens": 12,
    });
    expect(JSON.stringify(span.attributes)).not.toMatch(/private|fake-fixture-key/);
  });
  it.each(["provider", "missing final answer"])("marks caught %s run failures", async (failure) => {
    const { output, provider } = setup();
    const server = createServer(async (request, response) => {
      // A local tool can probe any listening loopback port; only model calls are counted.
      if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
        request.resume();
        response.writeHead(404).end();
        return;
      }
      for await (const _chunk of request) {
        /* Drain request body. */
      }
      if (failure === "provider") {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "private provider failure" } }));
        return;
      }
      response.setHeader("content-type", "text/event-stream");
      const delta =
        calls++ === 0
          ? {
              tool_calls: [
                {
                  index: 0,
                  id: "fixture-call",
                  type: "function",
                  function: {
                    name: "fixture_tool",
                    arguments: "{}",
                  },
                },
              ],
            }
          : {};
      response.end(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
      );
    });
    let calls = 0;
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const runtime = new PiAgentRuntime();
      const consume = async () => {
        for await (const _event of runtime.run({
          ...ids,
          threadId: "thread-fixture",
          prompt: "private prompt",
          instructions: "fixture",
          history: [],
          model: {
            provider: "openai-compatible",
            id: "fixture",
            baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
            allowPrivateEndpoint: true,
            apiKey: "fake-fixture-key",
            maxTokens: 256,
            contextWindow: 4096,
          },
          tools: [
            {
              name: "fixture_tool",
              description: "fixture",
              inputSchema: { type: "object", properties: {} },
            },
          ],
          executeTool: async () => ({ result: "done" }),
        })) {
          /* Consume the queue, including its failure. */
        }
      };
      await expect(consume()).rejects.toThrow(
        failure === "provider" ? "private provider failure" : MISSING_TOOL_FINAL_RESPONSE_ERROR,
      );
      await provider.forceFlush();
      const run = output.getFinishedSpans().find((span) => span.name === "rakazo.agent.run")!;
      expect(run.status.code).toBe(SpanStatusCode.ERROR);
      expect(run.events).toEqual([]);
      expect(JSON.stringify(run.attributes)).not.toContain("private");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  it.each([
    { capture: false, details: { error: "private tool failure" }, failed: true },
    { capture: true, details: { error: "private tool failure" }, failed: true },
    { capture: false, details: { isError: true }, failed: true },
    { capture: false, details: { error: "" }, failed: true },
    { capture: false, details: { error: false }, failed: true },
    { capture: false, details: { error: null, isError: false }, failed: false },
  ])("exports real Agent model/tool steps with %j", async ({ capture, details, failed }) => {
    const { output, provider } = setup(capture);
    vi.stubEnv("OTEL_CAPTURE_CONTENT", String(capture));
    let calls = 0;
    const server = createServer(async (request, response) => {
      // A local tool can probe any listening loopback port; only model calls are counted.
      if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
        request.resume();
        response.writeHead(404).end();
        return;
      }
      for await (const _chunk of request) {
        /* Drain request body. */
      }
      response.setHeader("content-type", "text/event-stream");
      calls += 1;
      const delta =
        calls === 1
          ? {
              tool_calls: [
                {
                  index: 0,
                  id: "fixture-call",
                  type: "function",
                  function: {
                    name: "fixture_tool",
                    arguments: JSON.stringify({ query: "private args" }),
                  },
                },
              ],
            }
          : { content: "private response" };
      response.end(
        `${[
          { id: "fixture", choices: [{ index: 0, delta, finish_reason: null }] },
          {
            id: "fixture",
            choices: [{ index: 0, delta: {}, finish_reason: calls === 1 ? "tool_calls" : "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
          },
        ]
          .map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
          .join("")}data: [DONE]\n\n`,
      );
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const executeTool = vi.fn(async () =>
        internalAgentToolResult({
          kind: "agent_tool_result" as const,
          content: [{ type: "text" as const, text: "private result" }],
          details,
        }),
      );
      const runtime = new PiAgentRuntime();
      for await (const _event of runtime.run({
        ...ids,
        threadId: "thread-fixture",
        prompt: "private prompt",
        secrets: ["private"],
        instructions: "fixture",
        history: [],
        model: {
          provider: "openai-compatible",
          id: "fixture",
          baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
          allowPrivateEndpoint: true,
          apiKey: "fake-fixture-key",
          maxTokens: 256,
          contextWindow: 4096,
        },
        tools: [
          {
            name: "fixture_tool",
            description: "fixture",
            inputSchema: {
              type: "object",
              properties: { query: { type: "string" } },
              required: ["query"],
            },
          },
        ],
        executeTool,
      })) {
        /* Exercise real Pi Agent model and tool lifecycle. */
      }
      await provider.forceFlush();
      expect(executeTool).toHaveBeenCalledOnce();
      const spans = output.getFinishedSpans();
      const requests = spans.filter((span) => span.name === "pi.ai.request");
      expect(requests).toHaveLength(2);
      const tool = spans.find((span) => span.name === "pi.agent.tool")!;
      expect(tool.attributes).toMatchObject({
        "rakazo.bot.id": ids.botId,
        "rakazo.run.id": ids.runId,
        "rakazo.routine.id": ids.routineId,
        "pi.agent.tool.name": "fixture_tool",
        "pi.agent.tool.success": !failed,
      });
      expect(tool.status.code).toBe(failed ? SpanStatusCode.ERROR : SpanStatusCode.UNSET);
      const data = JSON.stringify(spans.map((span) => span.attributes));
      expect(data).not.toContain("fake-fixture-key");
      expect(data).not.toContain("private");
      if (!capture) expect(data).not.toContain("[redacted]");
      if (capture) {
        expect(tool.attributes["pi.agent.tool.arguments"]).toContain("[redacted] args");
        expect(tool.attributes["pi.agent.tool.result"]).toContain("[redacted] result");
        expect(requests[0]?.attributes["pi.ai.prompt"]).toContain("[redacted] prompt");
        expect(requests[1]?.attributes["pi.ai.response"]).toContain("[redacted] response");
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });
});
