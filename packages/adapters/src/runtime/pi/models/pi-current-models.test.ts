import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { describe, expect, it } from "vitest";
import { modelsForRequest } from "../pi-runtime-models.js";
import { listPiCatalog } from "./pi-models.js";

describe("current model compatibility", () => {
  it.each([
    ["openai", "openai-responses", 272_000, ["low", "medium", "high", "xhigh", "max"]],
    [
      "openai-codex",
      "openai-codex-responses",
      272_000,
      ["minimal", "low", "medium", "high", "xhigh", "max"],
    ],
  ] as const)("offers GPT-6.3 Astra through %s", (provider, api, contextWindow, thinkingLevels) => {
    const id = "gpt-6.3-astra";
    const entries = listPiCatalog().filter(
      (entry) => entry.provider === provider && entry.id === id,
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      images: true,
      thinkingLevels,
      recommended: false,
    });
    const models = modelsForRequest({ model: { provider, id } }, provider);
    expect(models.getModel(provider, id)).toMatchObject({
      id,
      api,
      contextWindow,
      maxTokens: 128_000,
      cost: {
        input: 8,
        output: 40,
        cacheRead: 0.4,
        cacheWrite: 10,
        tiers: [
          { inputTokensAbove: 272_000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 },
        ],
      },
    });
  });

  it.each([
    ["openrouter", "anthropic/claude-opus-5.6", "Anthropic: Claude Opus 5.6"],
    ["openrouter", "anthropic/claude-sonnet-5.6", "Anthropic: Claude Sonnet 5.6"],
    ["openrouter", "openai/gpt-6.3-astra", "OpenAI: GPT-6.3 Astra"],
    ["vercel-ai-gateway", "anthropic/claude-opus-5.6", "Claude Opus 5.6"],
    ["vercel-ai-gateway", "anthropic/claude-sonnet-5.6", "Claude Sonnet 5.6"],
  ] as const)("offers %s/%s ahead of Pi's catalog", (provider, id, label) => {
    const entries = listPiCatalog().filter(
      (entry) => entry.provider === provider && entry.id === id,
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ label, images: true, recommended: false });
    expect(modelsForRequest({ model: { provider, id } }, provider).getModel(provider, id)).toEqual(
      expect.objectContaining({ id, name: label }),
    );
  });

  it.each([
    ["claude-opus-5-6", "Claude Opus 5.6", { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }],
    [
      "claude-sonnet-5-6",
      "Claude Sonnet 5.6",
      { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
    ],
  ] as const)("offers %s through anthropic ahead of Pi's catalog", (id, name, cost) => {
    const provider = "anthropic";
    const entries = listPiCatalog().filter(
      (entry) => entry.provider === provider && entry.id === id,
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      label: name,
      images: true,
      thinkingLevels: ["low", "medium", "high", "xhigh", "max"],
      contextWindow: 1_000_000,
      maxTokens: 128_000,
      recommended: false,
    });
    const model = modelsForRequest({ model: { provider, id } }, provider).getModel(provider, id);
    expect(model).toMatchObject({
      id,
      name,
      api: "anthropic-messages",
      contextWindow: 1_000_000,
      maxTokens: 128_000,
      cost,
      // Edited history must drop mismatched thinking, not fail the request.
      compat: { forceAdaptiveThinking: true, supportsMidConvoEffort: true },
    });
  });

  it.each([
    [
      "mistral-5-nano",
      "Mistral 5 Nano",
      { input: 0.105, output: 0.3, cacheRead: 0.0125, cacheWrite: 0 },
    ],
    [
      "mistral-5-flash",
      "Mistral 5 Flash",
      { input: 0.21, output: 0.6, cacheRead: 0.025, cacheWrite: 0 },
    ],
  ] as const)("offers %s through mistral ahead of Pi's catalog", (id, name, cost) => {
    const provider = "mistral";
    const entries = listPiCatalog().filter(
      (entry) => entry.provider === provider && entry.id === id,
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      label: name,
      images: true,
      reasoning: true,
      thinkingLevels: ["low", "high", "max"],
      contextWindow: 1_048_576,
      maxTokens: 256_000,
      recommended: false,
    });
    const model = modelsForRequest({ model: { provider, id } }, provider).getModel(provider, id);
    expect(model).toMatchObject({
      id,
      name,
      api: "mistral-conversations",
      provider,
      baseUrl: "https://api.mistral.ai",
      reasoning: true,
      contextWindow: 1_048_576,
      maxTokens: 256_000,
      cost,
    });
    expect(model?.input).toContain("image");
    expect(getSupportedThinkingLevels(model!)).toEqual(["low", "high", "max"]);
  });

  it.each([
    [
      "google",
      "gemini-helium",
      "Gemini Helium",
      "google-generative-ai",
      ["minimal", "low", "medium", "high", "xhigh"],
      65_536,
      { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
    ],
    [
      "google-vertex",
      "gemini-helium",
      "Gemini Helium",
      "google-vertex",
      ["minimal", "low", "medium", "high", "xhigh"],
      65_536,
      { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
    ],
    [
      "openrouter",
      "google/gemini-helium",
      "Google: Gemini Helium",
      "openai-completions",
      ["minimal", "low", "medium", "high", "xhigh"],
      65_536,
      { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
    ],
  ] as const)(
    "offers %s/%s ahead of Pi's catalog",
    (provider, id, name, api, thinkingLevels, maxTokens, cost) => {
      const entries = listPiCatalog().filter(
        (entry) => entry.provider === provider && entry.id === id,
      );
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        label: name,
        images: true,
        reasoning: true,
        thinkingLevels,
        contextWindow: 1_048_576,
        maxTokens,
        recommended: false,
      });
      const model = modelsForRequest({ model: { provider, id } }, provider).getModel(provider, id);
      expect(model).toMatchObject({
        id,
        name,
        api,
        provider,
        reasoning: true,
        contextWindow: 1_048_576,
        maxTokens,
        cost,
      });
      expect(model?.input).toContain("image");
      expect(getSupportedThinkingLevels(model!)).toEqual(thinkingLevels);
    },
  );

  it("disables strict tools for Bedrock Haiku in India", () => {
    const provider = "amazon-bedrock";
    const id = "in.anthropic.claude-haiku-4-5-20251001-v1:0";
    const model = modelsForRequest({ model: { provider, id } }, provider).getModel(provider, id);
    expect(model?.compat).toMatchObject({ supportsStrictMode: false });
  });

  it.each([
    ["anthropic", "claude-fable-5-2"],
    ["anthropic", "claude-sonnet-5-5"],
    ["openrouter", "anthropic/claude-fable-5.2"],
    ["vercel-ai-gateway", "anthropic/claude-fable-5.2"],
    ["amazon-bedrock", "global.anthropic.claude-fable-5-2"],
    ["amazon-bedrock", "us.anthropic.claude-fable-5-2"],
    ["opencode", "claude-haiku-5-5"],
    ["opencode", "claude-sonnet-5-5"],
    ["opencode-go", "claude-haiku-5-5"],
    ["openai", "gpt-6.2-sol"],
    ["openai", "gpt-6.2-astra"],
    ["azure", "gpt-6.2-sol"],
    ["azure", "gpt-6.2-astra"],
    ["openai-codex", "gpt-6.1-sol"],
    ["openai-codex", "gpt-6.2-sol"],
    ["openai-codex", "gpt-6.2-astra"],
    ["openrouter", "deepseek/deepseek-v4.1-flash-1017"],
    ["amazon-bedrock", "anthropic.claude-sonnet-5-5"],
    ["amazon-bedrock", "eu.anthropic.claude-sonnet-5-5"],
    ["amazon-bedrock", "global.anthropic.claude-sonnet-5-5"],
    ["amazon-bedrock", "global.moonshotai.kimi-k3"],
    ["amazon-bedrock", "global.openai.gpt-6-luna"],
    ["amazon-bedrock", "global.openai.gpt-6-sol"],
    ["amazon-bedrock", "global.openai.gpt-6.1-sol"],
    ["amazon-bedrock", "global.xai.grok-4.7"],
    ["amazon-bedrock", "global.zai.glm-5.3"],
    ["amazon-bedrock", "in.anthropic.claude-haiku-4-5-20251001-v1:0"],
    ["amazon-bedrock", "in.anthropic.claude-opus-5"],
    ["amazon-bedrock", "in.anthropic.claude-sonnet-5"],
    ["amazon-bedrock", "openai.gpt-6-luna"],
    ["amazon-bedrock", "openai.gpt-6-sol"],
    ["amazon-bedrock", "openai.gpt-6.1-sol"],
    ["amazon-bedrock", "us.anthropic.claude-sonnet-5-5"],
    ["amazon-bedrock", "us.moonshotai.kimi-k3"],
    ["amazon-bedrock", "us.openai.gpt-6-luna"],
    ["amazon-bedrock", "us.openai.gpt-6-sol"],
    ["amazon-bedrock", "us.openai.gpt-6.1-sol"],
    ["amazon-bedrock", "us.xai.grok-4.7"],
    ["amazon-bedrock", "us.zai.glm-5.3"],
    ["zai", "glm-5.4"],
    ["zai-coding-cn", "glm-5.4"],
  ])("ships %s/%s natively", (provider, id) => {
    expect(builtinModels().getModel(provider, id)).toBeDefined();
    expect(listPiCatalog().some((entry) => entry.provider === provider && entry.id === id)).toBe(
      true,
    );
    expect(
      modelsForRequest(
        { model: { provider, id } } as Parameters<typeof modelsForRequest>[0],
        provider,
      ).getModel(provider, id),
    ).toBeDefined();
  });
  it.each([
    ["anthropic", "claude-sonnet-5-5"],
    ["openai", "gpt-6.2-sol"],
    ["openai", "gpt-6.2-astra"],
    ["azure", "gpt-6.2-sol"],
    ["azure", "gpt-6.2-astra"],
    ["openai-codex", "gpt-6.1-sol"],
    ["openai-codex", "gpt-6.2-sol"],
    ["openai-codex", "gpt-6.2-astra"],
  ])("exposes %s/%s in the picker and runtime with valid efforts", (provider, id) => {
    const model = modelsForRequest(
      { model: { provider, id } } as Parameters<typeof modelsForRequest>[0],
      provider,
    ).getModel(provider, id);
    expect(model).toBeDefined();
    const levels = [
      ...(provider === "openai-codex" ? ["minimal"] : []),
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ];
    expect(getSupportedThinkingLevels(model!)).toEqual(levels);
    expect(model?.input).toContain("image");
    expect(
      listPiCatalog().find((entry) => entry.provider === provider && entry.id === id)
        ?.thinkingLevels,
    ).toEqual(levels);
  });
  const allLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  // Sonnet 5.5 always thinks, as on Anthropic's own API.
  const alwaysThinking = allLevels.filter((level) => level !== "off");
  it.each([
    ["us.anthropic.claude-sonnet-5-5", "us.anthropic.claude-sonnet-5", alwaysThinking],
    ["global.anthropic.claude-sonnet-5-5", "global.anthropic.claude-sonnet-5", alwaysThinking],
    [
      "us.openai.gpt-6.1-sol",
      "us.openai.gpt-6-astra",
      ["off", "minimal", "low", "medium", "high", "xhigh"],
    ],
  ])("lists Bedrock %s with the endpoint of %s and efforts %j", (id, baseId, levels) => {
    const catalog = listPiCatalog();
    expect(
      catalog.find((entry) => entry.provider === "amazon-bedrock" && entry.id === id)
        ?.thinkingLevels,
    ).toEqual(levels);
    const models = builtinModels();
    const model = models.getModel("amazon-bedrock", id);
    expect(model?.baseUrl).toBe(models.getModel("amazon-bedrock", baseId)?.baseUrl);
    expect(model?.input).toContain("image");
  });
  it.each([
    [
      "us.openai.gpt-6.1-sol",
      {
        input: 2.2,
        output: 11,
        cacheRead: 0.11,
        cacheWrite: 2.75,
        tiers: [
          { inputTokensAbove: 272000, input: 4.4, output: 16.5, cacheRead: 0.22, cacheWrite: 5.5 },
        ],
      },
    ],
    [
      "eu.anthropic.claude-sonnet-5-5",
      { input: 2.2, output: 11, cacheRead: 0.11, cacheWrite: 2.75 },
    ],
  ] as const)("uses catalog prices for Bedrock %s", (id, cost) => {
    const models = builtinModels();
    expect(models.getModel("amazon-bedrock", id)?.cost).toEqual(cost);
  });
  it.each([
    ["opencode", "claude-haiku-5-5", "claude-haiku-4-5", allLevels],
    ["opencode", "claude-sonnet-5-5", "claude-sonnet-5", alwaysThinking],
    ["opencode-go", "claude-haiku-5-5", "minimax-m3", allLevels],
  ])(
    "exposes %s/%s in the picker and runtime on the same endpoint as %s",
    (provider, id, baseId, levels) => {
      const models = modelsForRequest(
        { model: { provider, id } } as Parameters<typeof modelsForRequest>[0],
        provider,
      );
      const model = models.getModel(provider, id);
      const base = models.getModel(provider, baseId);
      expect(model).toBeDefined();
      expect(model?.baseUrl).toBe(base?.baseUrl);
      expect(model?.api).toBe(base?.api);
      expect(model?.input).toContain("image");
      expect(model?.contextWindow).toBe(1000000);
      expect(getSupportedThinkingLevels(model!)).toEqual(levels);
      expect(
        listPiCatalog().find((entry) => entry.provider === provider && entry.id === id)
          ?.thinkingLevels,
      ).toEqual(levels);
    },
  );
});
