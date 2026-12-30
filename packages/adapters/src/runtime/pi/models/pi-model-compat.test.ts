import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { describe, expect, it } from "vitest";
import { applyPiModelCompatibility } from "./pi-model-compat.js";

// Observed: 400 "minijinja: rendering failed: raise_exception: Unexpected message role."
// Qwen-style chat templates only render system, user, assistant and tool.
it.each([
  ["groq", "openai/gpt-oss-20b"],
  ["groq", "openai/gpt-oss-120b"],
  ["xiaomi", "mimo-v2.6-flash"],
])("sends system instructions to the %s %s chat template", async (provider, id) => {
  const models = applyPiModelCompatibility(builtinModels());
  const model = models.getModel(provider, id);
  expect(model).toBeDefined();
  if (!model) return;
  let roles: string[] = [];
  const result = await models
    .streamSimple(
      model,
      {
        systemPrompt: "Fixture instructions.",
        messages: [{ role: "user", content: "Fixture request.", timestamp: 1 }],
      },
      {
        apiKey: "fixture-key",
        reasoning: "low",
        maxRetries: 0,
        fetch: async (_input, init) => {
          const body = JSON.parse(String(init?.body)) as { messages: Array<{ role: string }> };
          roles = body.messages.map((message) => message.role);
          return new Response(
            'data: {"choices":[{"index":0,"delta":{"content":"Ready"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
            { headers: { "content-type": "text/event-stream" } },
          );
        },
      },
    )
    .result();
  expect(result.stopReason).toBe("stop");
  expect(roles).toEqual(["system", "user"]);
});

describe("Mistral 5 compatibility models", () => {
  it("adds Nano and Flash once, even when applied twice", () => {
    const models = applyPiModelCompatibility(applyPiModelCompatibility(builtinModels()));
    const ids = models
      .getProvider("mistral")!
      .getModels()
      .filter((model) => model.id.startsWith("mistral-5-"))
      .map((model) => model.id);
    expect(ids).toEqual(["mistral-5-nano", "mistral-5-flash"]);
  });

  it("keeps a native Mistral 5 entry Pi already ships", () => {
    const builtin = builtinModels();
    const mistral = builtin.getProvider("mistral")!;
    const base = builtin.getModel("mistral", "mistral-large-latest")!;
    const nativeNano = { ...base, id: "mistral-5-nano", name: "Mistral 5 Nano" };
    const providers = new Map<string, typeof mistral>([
      [mistral.id, { ...mistral, getModels: () => [base, nativeNano] }],
    ]);
    const fake = {
      getProvider: (id: string) => providers.get(id),
      getProviders: () => [...providers.values()],
      setProvider: (provider: typeof mistral) => providers.set(provider.id, provider),
      getModel: (provider: string, id: string) =>
        providers
          .get(provider)
          ?.getModels()
          .find((model) => model.id === id),
    } as unknown as Parameters<typeof applyPiModelCompatibility>[0];
    const models = applyPiModelCompatibility(fake);
    expect(
      models
        .getProvider("mistral")
        ?.getModels()
        .map((model) => model.id),
    ).toEqual(["mistral-large-latest", "mistral-5-nano", "mistral-5-flash"]);
    expect(models.getModel("mistral", "mistral-5-nano")).toBe(nativeNano);
  });
});

describe("Claude 5.6 compatibility models", () => {
  it("adds Opus and Sonnet once, even when applied twice", () => {
    const models = applyPiModelCompatibility(applyPiModelCompatibility(builtinModels()));
    const ids = models
      .getProvider("anthropic")!
      .getModels()
      .filter((model) => model.id.endsWith("-5-6"))
      .map((model) => model.id);
    expect(ids).toEqual(["claude-opus-5-6", "claude-sonnet-5-6"]);
  });

  it("keeps a native Claude 5.6 entry Pi already ships", () => {
    const models = builtinModels();
    const anthropic = models.getProvider("anthropic")!;
    const base = models.getModel("anthropic", "claude-opus-5-5")!;
    const native = { ...base, id: "claude-opus-5-6", name: "Native Opus" } as typeof base;
    const listed = [...anthropic.getModels(), native];
    models.setProvider({ ...anthropic, getModels: () => listed, getAllModels: () => listed });
    const result = applyPiModelCompatibility(models).getProvider("anthropic")!.getModels();
    expect(result.filter((model) => model.id === "claude-opus-5-6")).toEqual([native]);
    expect(result.some((model) => model.id === "claude-sonnet-5-6")).toBe(true);
  });
});

describe("MiniMax M4 compatibility models", () => {
  it("adds MiniMax-M4 once for minimax and minimax-cn, even when applied twice", () => {
    const models = applyPiModelCompatibility(applyPiModelCompatibility(builtinModels()));
    for (const provider of ["minimax", "minimax-cn"] as const) {
      const matches = models
        .getProvider(provider)!
        .getModels()
        .filter((model) => model.id === "MiniMax-M4");
      expect(matches).toHaveLength(1);
    }
  });

  it("keeps a native MiniMax-M4 entry Pi already ships", () => {
    const models = builtinModels();
    const minimax = models.getProvider("minimax")!;
    const base = models.getModel("minimax", "MiniMax-M3")!;
    const native = { ...base, id: "MiniMax-M4", name: "Native MiniMax-M4" } as typeof base;
    const listed = [...minimax.getModels(), native];
    models.setProvider({ ...minimax, getModels: () => listed, getAllModels: () => listed });
    const result = applyPiModelCompatibility(models).getProvider("minimax")!.getModels();
    expect(result.filter((model) => model.id === "MiniMax-M4")).toEqual([native]);
  });
});

describe("provider compatibility boundaries", () => {
  it("keeps other providers unchanged", () => {
    const original = builtinModels();
    const xai = original.getProvider("xai");
    expect(xai).toBeDefined();
    expect(applyPiModelCompatibility(original).getProvider("xai")).toBe(xai);
  });
});

// Observed: "Unsupported Google thinking level mapping for google/gemini-4-neon: xhigh -> xhigh".
it.each([
  ["google", "gemini-4-neon"],
  ["google-vertex", "gemini-4-hydrogen"],
  ["opencode", "gemini-4-neon"],
])("sends Extra high to %s/%s as Google's highest level", async (provider, id) => {
  const models = applyPiModelCompatibility(builtinModels());
  const model = models.getModel(provider, id);
  expect(model).toBeDefined();
  if (!model) return;
  expect(getSupportedThinkingLevels(model)).not.toContain("xhigh");
  let thinkingLevel: unknown;
  const result = await models
    .streamSimple(
      model,
      { messages: [{ role: "user", content: "Fixture request.", timestamp: 1 }] },
      {
        apiKey: "fixture-key",
        reasoning: "xhigh",
        maxRetries: 0,
        fetch: async (_input, init) => {
          const body = JSON.parse(String(init?.body)) as {
            generationConfig?: { thinkingConfig?: { thinkingLevel?: string } };
          };
          thinkingLevel = body.generationConfig?.thinkingConfig?.thinkingLevel;
          return new Response(
            'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Ready"}]},"finishReason":"STOP"}]}\n\n',
            { headers: { "content-type": "text/event-stream" } },
          );
        },
      },
    )
    .result();
  expect(result.errorMessage).toBeUndefined();
  expect(thinkingLevel).toBe("HIGH");
});

describe("Gemini Helium compatibility models", () => {
  it("adds gemini-helium once, even when applied twice", () => {
    const models = applyPiModelCompatibility(applyPiModelCompatibility(builtinModels()));
    for (const [provider, id] of [
      ["google", "gemini-helium"],
      ["google-vertex", "gemini-helium"],
      ["opencode", "gemini-helium"],
      ["openrouter", "google/gemini-helium"],
      ["vercel-ai-gateway", "google/gemini-helium"],
      ["github-copilot", "gemini-helium"],
    ] as const) {
      const matches = models
        .getProvider(provider)!
        .getModels()
        .filter((model) => model.id === id);
      expect(matches).toHaveLength(1);
    }
  });

  it("keeps a native Gemini Helium entry Pi already ships", () => {
    const models = builtinModels();
    const google = models.getProvider("google")!;
    const base = models.getModel("google", "gemini-4-hydrogen")!;
    const native = {
      ...base,
      id: "gemini-helium",
      name: "Native Helium",
      thinkingLevelMap: { ...base.thinkingLevelMap, xhigh: null },
    } as typeof base;
    const listed = [...google.getModels(), native];
    models.setProvider({ ...google, getModels: () => listed, getAllModels: () => listed });
    const result = applyPiModelCompatibility(models).getProvider("google")!.getModels();
    expect(result.filter((model) => model.id === "gemini-helium")).toEqual([native]);
  });

  it.each([
    [undefined, "MINIMAL"],
    ["minimal", "MINIMAL"],
    ["low", "LOW"],
    ["medium", "MEDIUM"],
    ["high", "HIGH"],
    ["xhigh", "HIGH"],
  ] as const)(
    "sends thinkingLevel instead of thinkingBudget for google/gemini-helium (%s)",
    async (reasoning, expected) => {
      const models = applyPiModelCompatibility(builtinModels());
      const model = models.getModel("google", "gemini-helium");
      expect(model).toBeDefined();
      if (!model) return;
      let thinkingConfig: Record<string, unknown> | undefined;
      const result = await models
        .streamSimple(
          model,
          { messages: [{ role: "user", content: "Fixture request.", timestamp: 1 }] },
          {
            apiKey: "fixture-key",
            ...(reasoning ? { reasoning } : {}),
            maxRetries: 0,
            fetch: async (_input, init) => {
              const body = JSON.parse(String(init?.body)) as {
                generationConfig?: { thinkingConfig?: Record<string, unknown> };
              };
              thinkingConfig = body.generationConfig?.thinkingConfig;
              return new Response(
                'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Ready"}]},"finishReason":"STOP"}]}\n\n',
                { headers: { "content-type": "text/event-stream" } },
              );
            },
          },
        )
        .result();
      expect(result.errorMessage).toBeUndefined();
      expect(thinkingConfig?.thinkingLevel).toBe(expected);
      expect(thinkingConfig).not.toHaveProperty("thinkingBudget");
    },
  );
});
