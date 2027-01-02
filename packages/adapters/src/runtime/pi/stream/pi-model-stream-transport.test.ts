import { once } from "node:events";
import type { ServerResponse } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo, TcpNetConnectOpts } from "node:net";
import net, { connect } from "node:net";
import type { Api, Model } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { normalizeRunError, runFailureError } from "@rakazo/core";
import type * as Undici from "undici";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const agentOptions = vi.hoisted(() => [] as Record<string, unknown>[]);

vi.mock("undici", async (importOriginal) => {
  const undici = await importOriginal<typeof Undici>();
  class RecordedAgent extends undici.Agent {
    constructor(options?: ConstructorParameters<typeof undici.Agent>[0]) {
      super(options);
      agentOptions.push({ ...options });
    }
  }
  return { ...undici, Agent: RecordedAgent };
});

let currentRespond: (response: ServerResponse) => void = () => {};
let sharedBaseUrl = "";
const sharedServer = createServer((request, response) => {
  request.resume();
  request.on("end", () => currentRespond(response));
});

beforeAll(async () => {
  sharedServer.listen(0, "127.0.0.1");
  await once(sharedServer, "listening");
  const address = sharedServer.address();
  if (!address || typeof address === "string") throw new Error("Fixture endpoint unavailable");
  sharedBaseUrl = `http://127.0.0.1:${address.port}/v1`;
});

afterAll(async () => {
  sharedServer.closeAllConnections();
  sharedServer.close();
  await once(sharedServer, "close");
});

afterEach(() => {
  agentOptions.length = 0;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** The spy is typed from the last overload, `connect(path)`; undici passes options. */
function firstAttemptTimeout(spy: { mock: { calls: unknown[][] } }) {
  return (spy.mock.calls[0]?.[0] as TcpNetConnectOpts | undefined)?.autoSelectFamilyAttemptTimeout;
}

const finished = `data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta: { role: "assistant", content: "Ready" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;

/** Runs one real turn against a fake OpenAI-compatible server that answers with `respond`. */
async function runTurn(
  provider: "local" | "openai-compatible",
  respond: (response: ServerResponse) => void,
  retries = 0,
  options: { resetModules?: boolean } = {},
) {
  vi.stubEnv("RAKAZO_LOCAL_MODELS", "example-model");
  vi.stubEnv("MODEL_STREAM_MAX_RETRIES", String(retries));
  vi.stubEnv("MODEL_STREAM_TIMEOUT_MS", "1000");
  vi.stubEnv("RAKAZO_LOCAL_MODELS_URL", sharedBaseUrl);
  currentRespond = respond;
  if (options.resetModules) vi.resetModules();
  const { PiAgentRuntime } = await import("../pi-runtime.js");
  const events = [];
  for await (const event of new PiAgentRuntime().run(
    {
      botId: "bot-fixture",
      threadId: "thread-fixture",
      runId: "run-transport",
      prompt: "Continue",
      instructions: "Answer briefly.",
      history: [],
      tools: [],
      model: {
        provider,
        id: "example-model",
        ...(provider === "local" ? {} : { baseUrl: sharedBaseUrl, allowPrivateEndpoint: true }),
      },
    },
    { signal: AbortSignal.timeout(15_000) },
  )) {
    events.push(event);
  }
  return events;
}

describe.each(["local", "openai-compatible"] as const)("%s model stream transport", (provider) => {
  it("leaves header and body waits to the runtime instead of undici's 5-minute limits", async () => {
    const events = await runTurn(provider, (response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(finished);
    });
    expect(events).toContainEqual(expect.objectContaining({ type: "done", text: "Ready" }));
    expect(agentOptions).toContainEqual(
      expect.objectContaining({ headersTimeout: 0, bodyTimeout: 0, allowH2: false }),
    );
  });

  it("gives each address of a connect longer than Node's default before trying the next", async () => {
    const spy = vi.spyOn(net, "connect");
    await runTurn(provider, (response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(finished);
    });
    expect(firstAttemptTimeout(spy)).toBeGreaterThan(
      net.getDefaultAutoSelectFamilyAttemptTimeout(),
    );
  });

  it("still bounds the wait for response headers", async () => {
    await expect(runTurn(provider, () => {})).rejects.toThrow(/timeout|timed out/i);
  });

  it("still aborts a response body that stays silent", async () => {
    vi.stubEnv("MODEL_STREAM_IDLE_TIMEOUT_MS", "100");
    await expect(
      runTurn(provider, (response) => {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.flushHeaders();
      }),
    ).rejects.toThrow("Model stream idle timeout");
  });

  it("names why a stream that started was cut off", async () => {
    await expect(
      runTurn(provider, (response) => {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(": still thinking\n\n", () => response.socket?.destroy());
      }),
    ).rejects.toThrow("terminated (other side closed)");
  });

  it("keeps thoughts a model writes into its answer text out of the reply", async () => {
    const chunk = (content: string, finish_reason: string | null = null) =>
      `data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason }] })}\n\n`;
    const events = await runTurn(provider, (response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(chunk("<think>\nThe user wants a short "));
      response.write(chunk("confirmation.\n</th"));
      response.write(chunk("ink>\n\nRea"));
      response.end(`${chunk("dy", "stop")}data: [DONE]\n\n`);
    });
    expect(events).toContainEqual(expect.objectContaining({ type: "done", text: "Ready" }));
    const streamed = events
      .flatMap((event) => (event.type === "text" ? [event.text] : []))
      .join("");
    expect(streamed).toBe("Ready");
    expect(events).toContainEqual({ type: "thinking", active: true });
  });
});

it.each([
  { code: "model_cooldown", reset_seconds: 7200 },
  {
    type: "rate_limit_error",
    message:
      "All credentials for model fixture are cooling down (last error: HTTP 403) (retry after 2h0m0s)",
  },
])("honors a model cooldown beyond the call deadline: %j", async (refusal) => {
  const start = Date.now();
  let requests = 0;
  const turn = runTurn(
    "openai-compatible",
    (response) => {
      requests++;
      if ("type" in refusal) response.setHeader("retry-after", "7200");
      response.writeHead(429, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { ...refusal, last_upstream_error: "x".repeat(400) } }));
    },
    1,
  );
  const failure = await turn.catch((error: Error) => error);
  if (!(failure instanceof Error)) throw new Error("Expected the turn to fail");
  expect(failure.name).toBe("TransientModelError");
  expect(requests).toBe(1);
  const displayed = runFailureError({ type: "run.failed", payload: { error: failure.message } });
  const error = normalizeRunError(displayed!);
  expect(error.kind).toBe("rate");
  expect(error.resetAt).toBeGreaterThanOrEqual(start + 7_200_000);
  expect(error.resetAt).toBeLessThanOrEqual(Date.now() + 7_200_000);
  expect(error.summary).toContain(
    new Intl.DateTimeFormat("en-US", { timeStyle: "long" }).format(error.resetAt),
  );
  expect(
    normalizeRunError(failure.message, undefined, "en", start + 7_200_000 + 60_000).resetAt,
  ).toBeUndefined();
});

it("gives a hosted provider's connect the same longer wait per address", async () => {
  let requests = 0;
  const server = createServer((request, response) => {
    requests += 1;
    request.resume();
    request.on("end", () => response.end());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const spy = vi.spyOn(net, "connect");
  vi.resetModules();
  const { reliableModelStream } = await import("./pi-runtime-stream.js");
  const model: Model<Api> = {
    provider: "openai",
    api: "openai-completions",
    id: "example-model",
    name: "Fixture",
    baseUrl: `http://127.0.0.1:${port}/v1`,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32_768,
    maxTokens: 4_096,
  };
  try {
    const stream = reliableModelStream(
      builtinModels(),
      model,
      { messages: [{ role: "user", content: "Continue", timestamp: 0 }] },
      { apiKey: "fake-key", maxRetries: 0 },
      undefined,
    );
    await stream.result();
    expect(requests).toBe(1);
    expect(agentOptions).toContainEqual(
      expect.objectContaining({ headersTimeout: 0, bodyTimeout: 0, allowH2: false }),
    );
    expect(firstAttemptTimeout(spy)).toBeGreaterThan(
      net.getDefaultAutoSelectFamilyAttemptTimeout(),
    );
  } finally {
    server.closeAllConnections();
    server.close();
    await once(server, "close");
  }
});

it("still bounds a hosted provider's wait for response headers", async () => {
  vi.stubEnv("MODEL_STREAM_TIMEOUT_MS", "1000");
  vi.stubEnv("MODEL_STREAM_MAX_RETRIES", "0");
  const server = createServer((request) => {
    request.resume();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  vi.resetModules();
  const { reliableModelStream } = await import("./pi-runtime-stream.js");
  const model: Model<Api> = {
    provider: "openai",
    api: "openai-completions",
    id: "example-model",
    name: "Fixture",
    baseUrl: `http://127.0.0.1:${port}/v1`,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32_768,
    maxTokens: 4_096,
  };
  try {
    const stream = reliableModelStream(
      builtinModels(),
      model,
      { messages: [{ role: "user", content: "Continue", timestamp: 0 }] },
      { apiKey: "fake-key", maxRetries: 0 },
      undefined,
    );
    const result = await stream.result();
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toMatch(/timed out/i);
    expect(agentOptions).toContainEqual(
      expect.objectContaining({ headersTimeout: 0, bodyTimeout: 0, allowH2: false }),
    );
  } finally {
    server.closeAllConnections();
    server.close();
    await once(server, "close");
  }
});

it("retires the shared hosted model dispatcher after an HTTP/2 session teardown", async () => {
  let requests = 0;
  const server = createServer((request, response) => {
    requests += 1;
    request.resume();
    request.on("end", () => response.end());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  vi.resetModules();
  const undici = await import("undici");
  const { reliableModelStream } = await import("./pi-runtime-stream.js");
  const model: Model<Api> = {
    provider: "openai",
    api: "openai-completions",
    id: "example-model",
    name: "Fixture",
    baseUrl: `http://127.0.0.1:${port}/v1`,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32_768,
    maxTokens: 4_096,
  };
  const dispatchSpy = vi
    .spyOn(undici.Agent.prototype, "dispatch")
    .mockImplementationOnce((_opts, handler) => {
      handler.onResponseError?.(
        { abort() {}, pause() {}, resume() {}, aborted: false, paused: false, reason: null },
        Object.assign(new Error("The session has been destroyed"), {
          code: "ERR_HTTP2_INVALID_SESSION",
        }),
      );
      return false;
    });
  try {
    const first = reliableModelStream(
      builtinModels(),
      model,
      { messages: [{ role: "user", content: "Continue", timestamp: 0 }] },
      { apiKey: "fake-key", maxRetries: 0 },
      undefined,
    );
    await first.result();
    const afterFirst = agentOptions.length;
    expect(afterFirst).toBeGreaterThanOrEqual(1);
    expect(dispatchSpy).toHaveBeenCalledTimes(1);

    const second = reliableModelStream(
      builtinModels(),
      model,
      { messages: [{ role: "user", content: "Continue", timestamp: 0 }] },
      { apiKey: "fake-key", maxRetries: 0 },
      undefined,
    );
    await second.result();
    expect(requests).toBe(1);
    expect(agentOptions.length).toBeGreaterThan(afterFirst);
  } finally {
    server.closeAllConnections();
    server.close();
    await once(server, "close");
  }
});

describe("local model stream through a proxy", () => {
  it("keeps the proxy Node's fetch was told to use", async () => {
    const proxied: string[] = [];
    // Tunnels CONNECT to the target and answers plain proxied requests itself.
    const proxy = createServer((request, response) => {
      proxied.push(request.url ?? "");
      request.resume();
      request.on("end", () => {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(finished);
      });
    });
    proxy.on("connect", (request, client, head) => {
      proxied.push(request.url ?? "");
      const [host, port] = (request.url ?? "").split(":");
      const upstream = connect(Number(port), host, () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      upstream.on("error", () => client.destroy());
      client.on("error", () => upstream.destroy());
    });
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    const address = proxy.address();
    if (!address || typeof address === "string") throw new Error("Fixture proxy unavailable");
    vi.stubEnv("NODE_USE_ENV_PROXY", "1");
    vi.stubEnv("HTTP_PROXY", `http://127.0.0.1:${address.port}`);
    vi.stubEnv("NO_PROXY", "");
    try {
      const events = await runTurn(
        "local",
        (response) => {
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.end(finished);
        },
        0,
        { resetModules: true },
      );
      expect(events).toContainEqual(expect.objectContaining({ type: "done", text: "Ready" }));
      expect(proxied).not.toHaveLength(0);
    } finally {
      proxy.closeAllConnections();
      proxy.close();
      await once(proxy, "close");
    }
  });
});
