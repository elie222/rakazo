import { once } from "node:events";
import type { IncomingMessage } from "node:http";
import { createServer } from "node:http";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  LOCAL_PROVIDER_ID,
  localBaseUrl,
  localModelLimits,
  localProvider,
  readLocalModelDetails,
  registerLocalProvider,
} from "./pi-local-provider.js";
import { localModelIds } from "./pi-local-provider-id.js";

const ENV_KEYS = [
  "RAKAZO_LOCAL_MODELS",
  "RAKAZO_LOCAL_MODELS_URL",
  "RAKAZO_LOCAL_MODELS_API_KEY",
  "RAKAZO_LOCAL_CONTEXT_WINDOW",
  "RAKAZO_LOCAL_MAX_TOKENS",
  "RAKAZO_LOCAL_TOKENS_PER_MINUTE",
  "RAKAZO_LOCAL_REASONING_MODELS",
  "RAKAZO_LOCAL_VISION_MODELS",
] as const;

const saved = new Map<string, string | undefined>();
for (const key of ENV_KEYS) saved.set(key, process.env[key]);

afterEach(() => {
  vi.restoreAllMocks();
  for (const key of ENV_KEYS) {
    const value = saved.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function setModels(value: string | undefined) {
  if (value === undefined) delete process.env.RAKAZO_LOCAL_MODELS;
  else process.env.RAKAZO_LOCAL_MODELS = value;
}

async function serveListing(body: unknown) {
  const requests: IncomingMessage[] = [];
  const server = createServer((request, response) => {
    requests.push(request);
    if (body === null) response.writeHead(503);
    else if (body === "redirect") response.writeHead(302, { location: "/other" });
    else response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test server address");
  process.env.RAKAZO_LOCAL_MODELS_URL = `http://127.0.0.1:${address.port}/v1`;
  return requests;
}

describe("local model provider", () => {
  it("stays absent when no local models are configured", () => {
    setModels(undefined);
    expect(localProvider()).toBeUndefined();

    // Blank and whitespace-only values are configuration noise, not a model id.
    setModels("");
    expect(localProvider()).toBeUndefined();
    setModels("  ,  ,");
    expect(localProvider()).toBeUndefined();
  });

  it("exposes each configured model id verbatim", () => {
    setModels("qwen3:4b, llama3.1:8b");
    const provider = localProvider();
    expect(provider?.id).toBe(LOCAL_PROVIDER_ID);
    expect(provider?.getModels().map((model) => model.id)).toEqual(["qwen3:4b", "llama3.1:8b"]);
  });

  it("keeps routing order, vision and unnamed models when the operator supplies names", () => {
    setModels('[{"id":"chat:4b","name":" Fast, small "},{"id":"2"}]');
    process.env.RAKAZO_LOCAL_VISION_MODELS = "chat:4b";
    expect(localModelIds()).toEqual(["chat:4b", "2"]);
    expect(localProvider()?.getModels()).toMatchObject([
      { id: "chat:4b", name: "Fast, small", input: ["text", "image"] },
      { id: "2", name: "2", input: ["text"] },
    ]);
  });

  it.each(['[{"id":', '[{"id":" "}]', '[{"id":"chat","name":42}]'])(
    "rejects invalid model lists without echoing their contents",
    (value) => {
      setModels(value);
      expect(localProvider).toThrow(/RAKAZO_LOCAL_MODELS/);
    },
  );

  it("bills nothing, because the model runs on the operator's own hardware", () => {
    setModels("qwen3:4b");
    const model = localProvider()?.getModels()[0];
    expect(model?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  });

  it("defaults to the Ollama endpoint and honours an override", () => {
    delete process.env.RAKAZO_LOCAL_MODELS_URL;
    expect(localBaseUrl()).toBe("http://127.0.0.1:11434/v1");

    process.env.RAKAZO_LOCAL_MODELS_URL = "http://127.0.0.1:1234/v1";
    setModels("some-local-model");
    expect(localBaseUrl()).toBe("http://127.0.0.1:1234/v1");
    expect(localProvider()?.getModels()[0]?.baseUrl).toBe("http://127.0.0.1:1234/v1");
  });

  it("adds the /v1 path and drops trailing slashes, like the connection form", () => {
    const expected = "http://host:11434/v1";
    for (const value of [
      "http://host:11434",
      "http://host:11434/",
      "http://host:11434/v1",
      "http://host:11434/v1/",
      " http://host:11434/v1 ",
    ]) {
      process.env.RAKAZO_LOCAL_MODELS_URL = value;
      expect(localBaseUrl(), `endpoint "${value}"`).toBe(expected);
    }
  });

  it("keeps a versioned path and names the variable when the URL holds credentials", () => {
    process.env.RAKAZO_LOCAL_MODELS_URL = "http://host:1234/api/v1/";
    expect(localBaseUrl()).toBe("http://host:1234/api/v1");
    process.env.RAKAZO_LOCAL_MODELS_URL = "http://user:pass@host:11434/v1";
    expect(() => localBaseUrl()).toThrow(/RAKAZO_LOCAL_MODELS_URL must not contain credentials/);
  });

  it("rejects an invalid or non-HTTP endpoint", () => {
    for (const bad of ["not-a-url", "file:///tmp/model.sock", "ftp://127.0.0.1/models"]) {
      process.env.RAKAZO_LOCAL_MODELS_URL = bad;
      expect(() => localBaseUrl(), `endpoint "${bad}"`).toThrow(
        /RAKAZO_LOCAL_MODELS_URL must be an absolute HTTP\(S\) URL/,
      );
    }
  });

  it("defaults token limits when unset, and honours valid overrides", () => {
    setModels("qwen3:4b");
    delete process.env.RAKAZO_LOCAL_CONTEXT_WINDOW;
    delete process.env.RAKAZO_LOCAL_MAX_TOKENS;
    let model = localProvider()?.getModels()[0];
    expect(model?.contextWindow).toBe(32_768);
    expect(model?.maxTokens).toBe(4_096);

    process.env.RAKAZO_LOCAL_CONTEXT_WINDOW = "8192";
    process.env.RAKAZO_LOCAL_MAX_TOKENS = "512";
    model = localProvider()?.getModels()[0];
    expect(model?.contextWindow).toBe(8192);
    expect(model?.maxTokens).toBe(512);
  });

  it("rejects token limits that are not positive integers", () => {
    setModels("qwen3:4b");
    // A typo must not masquerade as the default, and a negative or fractional
    // window must not reach the model definition.
    for (const bad of ["abc", "-5", "0", "3.7", "Infinity", "1e400"]) {
      process.env.RAKAZO_LOCAL_CONTEXT_WINDOW = bad;
      expect(() => localProvider(), `context window "${bad}"`).toThrow(
        /RAKAZO_LOCAL_CONTEXT_WINDOW must be a positive integer/,
      );
    }
    delete process.env.RAKAZO_LOCAL_CONTEXT_WINDOW;

    process.env.RAKAZO_LOCAL_MAX_TOKENS = "-1";
    expect(() => localProvider()).toThrow(/RAKAZO_LOCAL_MAX_TOKENS must be a positive integer/);
    delete process.env.RAKAZO_LOCAL_MAX_TOKENS;

    for (const bad of ["abc", "-5", "0", "3.7"]) {
      process.env.RAKAZO_LOCAL_TOKENS_PER_MINUTE = bad;
      expect(() => localProvider(), `tokens per minute "${bad}"`).toThrow(
        /RAKAZO_LOCAL_TOKENS_PER_MINUTE must be a positive integer/,
      );
    }
  });

  it("marks only the exact model ids the operator declares as reasoning", () => {
    setModels("qwen3:4b, llama3.1:8b, qwen3");
    process.env.RAKAZO_LOCAL_REASONING_MODELS = " qwen3:4b , ,unknown-model";
    const [listed, plain, prefix] = localProvider()?.getModels() ?? [];
    expect(listed).toMatchObject({
      reasoning: true,
      compat: {
        supportsDeveloperRole: false,
        supportsReasoningEffort: true,
        thinkingFormat: "openai",
      },
      thinkingLevelMap: { off: "none", xhigh: "xhigh", max: "max" },
    });
    // Unlisted models keep the exact non-reasoning shape, so no effort field reaches their server.
    for (const model of [plain, prefix]) {
      expect(model?.reasoning).toBe(false);
      expect(model?.compat).toEqual({
        supportsDeveloperRole: false,
        supportsReasoningEffort: false,
      });
      expect(model?.thinkingLevelMap).toBeUndefined();
    }
  });

  it("registers onto a Models collection only when configured", () => {
    setModels(undefined);
    const bare = registerLocalProvider(builtinModels());
    expect(bare.getProviders().some((p) => p.id === LOCAL_PROVIDER_ID)).toBe(false);

    setModels("qwen3:4b");
    const withLocal = registerLocalProvider(builtinModels());
    expect(withLocal.getModel(LOCAL_PROVIDER_ID, "qwen3:4b")).toBeDefined();
  });

  it("keeps the automatic cap on the model used for length recovery", () => {
    delete process.env.RAKAZO_LOCAL_MAX_TOKENS;
    delete process.env.RAKAZO_LOCAL_CONTEXT_WINDOW;
    expect(localModelLimits({}, { contextWindow: 200_000, maxTokens: 100_000 })).toEqual({
      contextWindow: 200_000,
      maxTokens: 32_768,
    });
    expect(localModelLimits({}, { contextWindow: 64_000 })).toEqual({
      contextWindow: 64_000,
      maxTokens: 4096,
    });
  });

  it("uses auto values only as per-field fallbacks and keeps connection limits", () => {
    process.env.RAKAZO_LOCAL_CONTEXT_WINDOW = "auto:48000";
    process.env.RAKAZO_LOCAL_MAX_TOKENS = "auto:3072";
    const listed = { contextWindow: 196_608, maxTokens: 49_152 };
    expect(localModelLimits({}, listed)).toEqual(listed);
    expect(localModelLimits({})).toEqual({ contextWindow: 48_000, maxTokens: 3072 });
    expect(localModelLimits({}, { contextWindow: 16_000 })).toEqual({
      contextWindow: 16_000,
      maxTokens: 3072,
    });
    expect(localModelLimits({ maxTokens: 512 }, listed).maxTokens).toBe(512);
    process.env.RAKAZO_LOCAL_CONTEXT_WINDOW = "auto:0";
    expect(() => localModelLimits({}, listed)).toThrow(/positive integer/);
  });

  it("reads bounded metadata for configured ids and shares concurrent probes", async () => {
    setModels("example-model");
    process.env.RAKAZO_LOCAL_MODELS_API_KEY = "operator-key";
    const requests = await serveListing({
      data: [
        { id: "example-model", metadata: { context_window: 100_000, max_output_tokens: 20_000 } },
        { id: "not-configured", context_window: 48_000 },
      ],
    });

    const [first, second] = await Promise.all([readLocalModelDetails(), readLocalModelDetails()]);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe("/v1/models");
    expect(requests[0]?.headers.authorization).toBe("Bearer operator-key");
    expect(first).toEqual(
      new Map([["example-model", { contextWindow: 100_000, maxTokens: 20_000 }]]),
    );
    expect(second).toEqual(first);
    process.env.RAKAZO_LOCAL_MODELS_API_KEY = "changed";
    await readLocalModelDetails();
    expect(requests[1]?.headers.authorization).toBe("Bearer changed");
  });

  it.each([
    [
      "duplicate",
      {
        data: [
          { id: "example", max_tokens: 8000 },
          { id: "example", max_tokens: 4000 },
        ],
      },
    ],
    ["invalid", { data: [{ id: "example", max_tokens: -1, context_window: 0 }] }],
    ["oversize", { data: [{ id: "example", max_tokens: 8000 }], padding: "x".repeat(262144) }],
    ["malformed", { data: "broken" }],
    ["redirect", "redirect"],
    ["unavailable", null],
  ] as const)("ignores an unusable list and caches the result (%s)", async (_, body) => {
    setModels("example");
    const requests = await serveListing(body);
    expect((await readLocalModelDetails()).size).toBe(0);
    expect((await readLocalModelDetails()).size).toBe(0);
    expect(requests).toHaveLength(1);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 11_000);
    await readLocalModelDetails();
    expect(requests).toHaveLength(2);
  });
});
