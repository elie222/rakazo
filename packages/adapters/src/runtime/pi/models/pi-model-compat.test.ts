import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { describe, expect, it } from "vitest";
import { applyPiModelCompatibility } from "./pi-model-compat.js";

// Observed: 400 "minijinja: rendering failed: raise_exception: Unexpected message role."
// Qwen-style chat templates only render system, user, assistant and tool.
it.each([
  ["groq", "openai/gpt-oss-20b"],
  ["groq", "openai/gpt-oss-120b"],
  ["groq", "qwen/qwen3.6-27b"],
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

describe("provider compatibility boundaries", () => {
  it("keeps other providers unchanged", () => {
    const original = builtinModels();
    const openai = original.getProvider("openai");
    expect(openai).toBeDefined();
    expect(applyPiModelCompatibility(original).getProvider("openai")).toBe(openai);
  });

  it("fills zero-cost regional Bedrock catalog entries from sibling catalog pricing without synthesizing unlisted IDs", () => {
    const raw = builtinModels();
    const provider = raw.getProvider("amazon-bedrock")!;
    const listed = provider.getModels();
    const priced = listed.find((m) => m.id === "us.anthropic.claude-sonnet-5-5")!;
    const zeroedId = "eu.anthropic.claude-sonnet-5-5";
    const zeroed = {
      ...priced,
      id: zeroedId,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    raw.setProvider({
      ...provider,
      getModels: () => [...listed.filter((m) => m.id !== zeroedId), zeroed],
    });
    const models = applyPiModelCompatibility(raw);
    expect(models.getModel("amazon-bedrock", zeroedId)?.cost).toEqual(priced.cost);
    expect(
      models.getModel("amazon-bedrock", "ap.anthropic.claude-sonnet-5-5-unlisted"),
    ).toBeUndefined();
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
