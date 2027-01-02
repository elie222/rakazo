import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { ANTIGRAVITY_CLI_PROVIDER_ID } from "../providers/agent-cli/antigravity/provider-id.js";
import { credentialDigest } from "../secrets/credential-digest.js";
import type { ModelChoice } from "./model-choice.js";
import {
  connectedModelChoices,
  matchModelChoice,
  resolveModelChoice,
  words,
} from "./model-choice.js";
import { listModelCredentials } from "./model-credential-list.js";
import { modelDisplay } from "./model-display.js";
import { serializeModelSecret } from "./model-secret.js";
import { modelCredentialAuthKindsForSpace } from "./model-selection.js";

const choice = (provider: string, providerName: string, id: string, label: string) => ({
  provider,
  providerName,
  id,
  label,
});

const choices: ModelChoice[] = [
  choice("anthropic", "Anthropic", "claude-sonnet-4-5", "Claude Sonnet 4.5"),
  choice("anthropic", "Anthropic", "claude-sonnet-5", "Claude Sonnet 5"),
  choice("anthropic", "Anthropic", "claude-sonnet-5-5", "Claude Sonnet 5.5"),
  choice("openrouter", "OpenRouter", "anthropic/claude-sonnet-5.5", "Anthropic: Claude Sonnet 5.5"),
  choice("google", "Google", "gemini-3.7-flash", "Gemini 3.7 Flash"),
  choice("google", "Google", "gemini-3.8-flash", "Gemini 3.8 Flash"),
  choice("google", "Google", "gemini-3.8-flash-lite", "Gemini 3.8 Flash Lite"),
];

const matched = (query: string, preferred?: string) => {
  const { match } = matchModelChoice(choices, query, preferred);
  return match && `${match.provider}/${match.id}`;
};

describe("matchModelChoice", () => {
  it("matches exact ids, with or without the provider", () => {
    expect(matched("claude-sonnet-5")).toBe("anthropic/claude-sonnet-5");
    expect(matched("OpenRouter/anthropic/claude-sonnet-5.5")).toBe(
      "openrouter/anthropic/claude-sonnet-5.5",
    );
  });

  it("reads a loose name as the newest plain model of that family", () => {
    expect(matched("Claude Sonnet")).toBe("anthropic/claude-sonnet-5-5");
    expect(matched("gemini flash")).toBe("google/gemini-3.8-flash");
    expect(matched("Gemini Flash Lite")).toBe("google/gemini-3.8-flash-lite");
  });

  it("keeps a spoken version exact", () => {
    expect(matched("sonnet 5")).toBe("anthropic/claude-sonnet-5");
    expect(matched("Gemini 3.7 Flash")).toBe("google/gemini-3.7-flash");
  });

  it("prefers the bot's current provider", () => {
    expect(matched("Claude Sonnet", "openrouter")).toBe("openrouter/anthropic/claude-sonnet-5.5");
  });

  it("returns ranked candidates instead of guessing between equal matches", () => {
    const twins = [
      choice("google", "Google", "gemini-3.8-flash", "Gemini 3.8 Flash"),
      choice("google-vertex", "Vertex", "gemini-3.8-flash", "Gemini 3.8 Flash"),
    ];
    const { match, ranked } = matchModelChoice(twins, "Gemini 3.8 Flash");
    expect(match).toBeUndefined();
    expect(ranked).toHaveLength(2);
  });

  it("matches nothing for an unknown name", () => {
    expect(matchModelChoice(choices, "llama").ranked).toEqual([]);
  });
});

describe("hyphenated versions in ids", () => {
  it.each([
    ["claude-sonnet-5-5", ["claude", "sonnet", "5.5"]],
    ["gemini-2-0-flash", ["gemini", "2.0", "flash"]],
    ["claude-sonnet-4-5-20250929", ["claude", "sonnet", "4.5", "20250929"]],
    ["llama-3-1-8b", ["llama", "3.1", "8", "b"]],
    ["llama-3-8b", ["llama", "3", "8", "b"]],
    ["gpt-4-1106-preview", ["gpt", "4", "1106", "preview"]],
    ["gpt-4-0613", ["gpt", "4", "0613"]],
    ["o3-mini", ["o", "3", "mini"]],
    ["model-2026-11-05", ["model", "2026", "11", "05"]],
    ["gemini-2.5-flash-preview-05-20", ["gemini", "2.5", "flash", "preview", "05", "20"]],
    ["model-1-2-3", ["model", "1", "2", "3"]],
    ["deepseek-v3-1", ["deepseek", "v", "3.1"]],
    ["meta.llama3-1-8b", ["meta", "llama", "3.1", "8", "b"]],
    ["gemini-2-5-pro-preview-11-20", ["gemini", "2.5", "pro", "preview", "11", "20"]],
    ["gpt-4o-2024-11-20", ["gpt", "4", "o", "2024", "11", "20"]],
  ])("reads %s as %j", (id, expected) => {
    expect(words(id)).toEqual(expected);
  });

  // Custom servers list models by id alone, so the id is the label.
  const ids = [
    "claude-sonnet-5",
    "claude-sonnet-5-5",
    "claude-sonnet-4-5-20250929",
    "llama-3-1-8b",
    "llama-3-8b",
    "ministral-3-8b",
  ].map((id) => choice("openai-compatible", "OpenAI-compatible", id, id));
  const matchedId = (query: string) => matchModelChoice(ids, query).match?.id;

  it.each(["sonnet5.5", "Sonnet 5.5", "claude sonnet 5.5", "sonnet 5-5"])(
    "matches %s to claude-sonnet-5-5",
    (query) => {
      expect(matchedId(query)).toBe("claude-sonnet-5-5");
    },
  );

  it("keeps a spoken version exact and prefers the newest for a bare family", () => {
    expect(matchedId("sonnet 5")).toBe("claude-sonnet-5");
    expect(matchedId("sonnet 4.5")).toBe("claude-sonnet-4-5-20250929");
    expect(matchedId("sonnet")).toBe("claude-sonnet-5-5");
    expect(matchedId("llama 3.1")).toBe("llama-3-1-8b");
    expect(matchedId("llama 3")).toBe("llama-3-8b");
    // Spaced numbers stay apart, as they do against catalog labels: "3 8" is a size here.
    expect(matchedId("ministral 3 8")).toBe("ministral-3-8b");
  });
});

function connected(providers: string[]) {
  const credentials = providers.map((provider) => ({
    id: `cred-${provider}`,
    provider,
    secretId: `secret-${provider}`,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    userPreferences: [],
  }));
  const prisma = {
    userModelCredential: { findMany: vi.fn(async () => credentials) },
    secret: {
      findMany: vi.fn(async () =>
        credentials.map((credential) => ({ id: credential.secretId, ciphertext: "fake" })),
      ),
    },
  };
  return {
    prisma: prisma as unknown as PrismaClient,
    secretStore: { load: async () => "fake-api-key" },
  };
}

const scope = { userId: "user-1", spaceId: "space-1" };

describe("resolveModelChoice", () => {
  it("resolves a loose name against the connected providers' models", async () => {
    expect(
      await resolveModelChoice(connected(["google"]), scope, { model: "gemini flash" }),
    ).toEqual({ ok: true, provider: "google", model: "gemini-3.8-flash" });
  });

  it("names the provider to connect when only another provider has the model", async () => {
    const result = await resolveModelChoice(connected(["google"]), scope, {
      model: "Claude Sonnet",
    });
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringMatching(/connect .*Anthropic.* in Settings first/),
    });
  });

  it("passes an exact provider/id through for the model check to judge", async () => {
    expect(
      await resolveModelChoice(connected(["google"]), scope, { model: "google/gemini-live-x" }),
    ).toEqual({ ok: true, provider: "google", model: "gemini-live-x" });
  });

  it("says when no model anywhere matches", async () => {
    expect(await resolveModelChoice(connected([]), scope, { model: "zzz-unknown" })).toEqual({
      ok: false,
      error: 'No model matches "zzz-unknown". The user can connect a model provider in Settings.',
    });
  });

  it("bounds the echoed query in errors", async () => {
    const elsewhere = await resolveModelChoice(connected(["google"]), scope, {
      model: `${"claude ".repeat(10_000)}sonnet`,
    });
    expect(elsewhere).toMatchObject({ ok: false });
    if (!elsewhere.ok) {
      expect(elsewhere.error).toContain("No connected model matches");
      expect(elsewhere.error.length).toBeLessThan(600);
    }
    const nowhere = await resolveModelChoice(connected([]), scope, {
      model: "z".repeat(60_000),
    });
    expect(nowhere).toMatchObject({ ok: false });
    if (!nowhere.ok) expect(nowhere.error.length).toBeLessThan(400);
  });
});

/** A custom server connection the user named, serving two ids it lists itself. */
function customServer(
  load: () => Promise<string> = async () => secret,
  provider = "openai-compatible",
  stored: { id: string; ciphertext: string; modelDisplay: unknown } = {
    id: "secret-custom",
    ciphertext: "fake",
    modelDisplay: null,
  },
) {
  const credential = {
    id: "cred-custom",
    provider,
    label: "Home server",
    secretId: "secret-custom",
    createdAt: new Date(0),
    updatedAt: new Date(0),
    userPreferences: [
      {
        credentialId: "cred-custom",
        modelId: "local-llama",
        thinkingLevel: null,
        updatedAt: new Date(0),
      },
    ],
  };
  const prisma = {
    userModelCredential: {
      findMany: vi.fn(async () => [credential]),
      findFirst: async () => credential,
    },
    spaceMember: { findUnique: async () => null },
    spaceSettingOverride: { findUnique: async () => null },
    userModelRoleChoice: {
      findMany: async () => [{ position: 0, provider, modelId: "0", credentialId: credential.id }],
    },
    secret: {
      findMany: vi.fn(async () => [stored]),
      updateMany: async ({ data }: { data: { modelDisplay: unknown } }) =>
        Object.assign(stored, data),
    },
  };
  return {
    prisma: prisma as unknown as PrismaClient,
    secretStore: { load },
  };
}

const secret = JSON.stringify({
  kind: "openai_compatible",
  baseUrl: "http://models.example.test/v1",
  enabledModelIds: ["local-llama", "local-qwen"],
  listedModels: { "local-llama": { displayName: "Untrusted server label" } },
});

it("reads a personal main once and keeps its login out of display metadata", async () => {
  const provider = ANTIGRAVITY_CLI_PROVIDER_ID;
  const stored = { id: "secret-custom", ciphertext: "v2:fixture", modelDisplay: null };
  const profileId = "00000000-0000-4000-8000-000000000001";
  const load = vi.fn(async () =>
    serializeModelSecret({
      kind: "cli",
      profileId,
      enabledModelIds: ["chosen"],
      modelLabels: { chosen: "Chosen" },
    }),
  );
  const deps = customServer(load, provider, stored);
  Object.assign(deps.prisma, {
    spaceMember: { findUnique: async () => null },
    spaceSettingOverride: { findUnique: async () => null },
    userModelRoleChoice: { findMany: async () => [{ provider, modelId: "chosen", position: 0 }] },
    userModelPreference: { findMany: async () => [] },
  });
  const rows = await listModelCredentials(deps, scope, { showMainModel: true });
  expect(rows).toMatchObject([
    {
      isDefault: true,
      modelId: "chosen",
      enabledModelIds: ["chosen"],
      canRefreshModels: true,
      modelSettingsReadOnly: true,
      modelLabels: { chosen: "Chosen" },
    },
  ]);
  expect(load).toHaveBeenCalledOnce();
  expect(stored.modelDisplay).toBeNull();
  expect(JSON.stringify(rows)).not.toContain(profileId);
});

it("upgrades old API keys once, without trusting display settings for runs or after replacement", async () => {
  const stored = { id: "secret-custom", ciphertext: "v2:first", modelDisplay: null };
  const load = vi.fn(async () =>
    serializeModelSecret({ kind: "api_key", key: "fixture-private-key", maxTokens: 500 }),
  );
  const deps = customServer(load, "anthropic", stored);
  const catalog = () =>
    modelCredentialAuthKindsForSpace(deps.prisma, deps.secretStore, scope, undefined, "display");
  await catalog();
  expect(stored.modelDisplay).toMatchObject({ hasKey: true, maxTokens: 500 });
  expect(JSON.stringify(stored)).not.toContain("fixture-private-key");
  await catalog();
  expect(await listModelCredentials(deps, scope)).toMatchObject([{ hasKey: true, maxTokens: 500 }]);
  expect(load).toHaveBeenCalledTimes(1);
  load.mockRejectedValue(new Error("unreadable"));
  expect(await listModelCredentials(deps, scope, { runnable: true })).toEqual([]);
  stored.ciphertext = "v2:changed";
  expect(await listModelCredentials(deps, scope)).toMatchObject([{ hasKey: false }]);
  expect(load).toHaveBeenCalledTimes(3);
  load.mockResolvedValue(
    serializeModelSecret({ kind: "api_key", key: "replacement", maxTokens: 900 }),
  );
  for (let i = 0; i < 2; i++)
    expect(await listModelCredentials(deps, scope)).toMatchObject([{ maxTokens: 900 }]);
  expect(load).toHaveBeenCalledTimes(4);
});

it("reads rotated remote credentials even when their reference has not changed", async () => {
  const ref = "infisical:v1:example";
  const key = { kind: "api_key" as const, key: "fixture", maxTokens: 500 };
  expect(modelDisplay(key, ref)).toBeUndefined();
  const stored = {
    id: "secret-custom",
    ciphertext: ref,
    modelDisplay: { kind: "api_key", hasKey: true, maxTokens: 500, version: credentialDigest(ref) },
  };
  const load = vi.fn(async () => serializeModelSecret({ ...key, maxTokens: 900 }));
  const deps = customServer(load, "anthropic", stored);
  expect(await listModelCredentials(deps, scope)).toMatchObject([{ maxTokens: 900 }]);
  load.mockRejectedValue(new Error("removed"));
  expect(await listModelCredentials(deps, scope)).toMatchObject([{ hasKey: false }]);
});

it("retains hosted endpoint header names without keys, header values or arbitrary URLs", async () => {
  const hosted = {
    kind: "openai_compatible" as const,
    baseUrl: "https://ollama.com/v1",
    apiKey: "fixture-private-key",
    headers: { "X-Account": "fixture-private-value" },
    enabledModelIds: ["local-llama"],
    listedModels: { "local-llama": { displayName: "Local Chat" } },
  };
  const display = modelDisplay(hosted, "v2:fake");
  expect(display).toMatchObject({
    hasKey: true,
    headerNames: ["X-Account"],
    listedModels: hosted.listedModels,
  });
  expect(JSON.stringify(display)).not.toContain("fixture-private");
  expect(
    modelDisplay({ ...hosted, baseUrl: "https://example.test/private" }, "v2:fake"),
  ).toBeUndefined();
  const load = vi.fn(async () => serializeModelSecret(hosted));
  const deps = customServer(load, "openai-compatible", {
    id: "secret-custom",
    ciphertext: "v2:fake",
    modelDisplay: display,
  });
  expect(await listModelCredentials(deps, scope)).toEqual(
    await listModelCredentials(deps, scope, { runnable: true }),
  );
  expect(load).toHaveBeenCalledTimes(1);
});

describe("custom server models", () => {
  it("marks a pinned main model added only for display", async () => {
    const [shown] = await listModelCredentials(customServer(), scope, { showMainModel: true });
    expect(shown?.displayOnlyModelId).toBe("0");
    expect(shown?.modelId).toBe("0");
    expect(shown?.enabledModelIds).toEqual(["local-llama", "local-qwen"]);
  });

  it("keeps the implicit connection model named when the main model changes at the limit", async () => {
    const ids = Array.from({ length: 500 }, (_, i) => String(i));
    const deps = customServer(async () =>
      JSON.stringify({
        ...JSON.parse(secret),
        enabledModelIds: ids,
        listedModels: { "local-llama": { displayName: "Chat" }, "0": { displayName: "Chat" } },
      }),
    );
    const [shown] = await listModelCredentials(deps, scope, { showMainModel: true });
    expect(shown?.displayOnlyModelId).toBeUndefined();
    expect(shown?.preferenceModelId).toBe("local-llama");
    expect(shown?.enabledModelIds).toEqual([...ids, "local-llama"]);
    expect(shown?.modelLabels).toEqual({ "0": "Chat (0)", "local-llama": "Chat (local-llama)" });
  });

  it("lists the ids a custom connection serves under its own name", async () => {
    expect(await connectedModelChoices(customServer(), scope)).toEqual([
      {
        provider: "openai-compatible",
        providerName: "Home server",
        id: "local-llama",
        label: "local-llama",
      },
      {
        provider: "openai-compatible",
        providerName: "Home server",
        id: "local-qwen",
        label: "local-qwen",
      },
    ]);
  });

  it("lists nothing from a connection whose secret cannot be read", async () => {
    const unreadable = customServer(async () => {
      throw new Error("bad ciphertext");
    });
    expect(await connectedModelChoices(unreadable, scope)).toEqual([]);
  });

  it("leaves out only a connection whose secret is damaged", async () => {
    const damaged = customServer(async () => JSON.stringify({ kind: "openai_compatible" }));
    expect(await listModelCredentials(damaged, scope, { runnable: true })).toEqual([]);
  });

  it("adds no saved free-form id from a connection that is not a custom server", async () => {
    const deps = customServer(async () => "fake-api-key", "anthropic");
    const choices = await connectedModelChoices(deps, scope);
    expect(choices.map((choice) => choice.id)).not.toContain("local-llama");
  });

  it("leaves out a connection that must be signed in again, though settings still show it", async () => {
    const deps = customServer(
      async () => serializeModelSecret({ kind: "oauth", reconnectRequired: true }),
      "anthropic",
    );
    expect(await listModelCredentials(deps, scope, { runnable: true })).toEqual([]);
    expect(await listModelCredentials(deps, scope)).toMatchObject([{ reconnectRequired: true }]);
  });

  it("skips a provider the deployment does not allow without loading its secret", async () => {
    vi.stubEnv("RAKAZO_MODEL_PROVIDER_ALLOWLIST", "anthropic");
    const load = vi.fn(async () => secret);
    try {
      expect(await connectedModelChoices(customServer(load), scope)).toEqual([]);
      expect(load).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("resolves a custom model by its id alone, as a catalog model is", async () => {
    expect(await resolveModelChoice(customServer(), scope, { model: "local-qwen" })).toEqual({
      ok: true,
      provider: "openai-compatible",
      model: "local-qwen",
    });
  });
});
