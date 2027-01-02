import type { ModelCredential } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { newestModelsFirst } from "./model-providers.js";
import {
  catalogEntryFor,
  connectionModels,
  connectionServesModel,
  credentialModelSettings,
  modelCapabilitiesConfigurable,
  modelDefaultThinkingLevel,
  modelHasOwnSettings,
  modelSettingsDefaults,
  modelSettingsFields,
  modelSettingsForm,
  modelSettingsRequest,
  modelSettingsThinkingLevels,
  modelThinkingLevels,
  responseTimeoutChoices,
  savedThinkingLevel,
} from "./model-settings-form.js";

const COMPATIBLE = "openai-compatible";

function credential(overrides: Partial<ModelCredential> = {}): ModelCredential {
  return {
    id: "credential-fixture",
    provider: "zai",
    label: "Z.AI",
    hasKey: true,
    isDefault: true,
    ...overrides,
  };
}

const fields = {
  contextWindow: "",
  maxTokens: "",
  responseTimeoutMinutes: "",
  images: false,
  maxImagesPerPrompt: "",
  thinkingLevel: "off" as const,
};

describe("modelCapabilitiesConfigurable", () => {
  it("lets image input and thinking be set only where the catalog cannot describe the model", () => {
    expect(modelCapabilitiesConfigurable("zai", { live: true })).toBe(true);
    expect(modelCapabilitiesConfigurable("zai", undefined)).toBe(true);
    expect(modelCapabilitiesConfigurable(COMPATIBLE, {})).toBe(true);
    expect(modelCapabilitiesConfigurable("zai", {})).toBe(false);
  });
});

describe("modelSettingsDefaults", () => {
  it("shows the model card's limits, or what an OpenAI-compatible model runs with", () => {
    expect(modelSettingsDefaults("zai", { contextWindow: 200_000, maxTokens: 32_000 })).toEqual({
      contextWindow: 200_000,
      maxTokens: 32_000,
    });
    expect(modelSettingsDefaults(COMPATIBLE, undefined)).toEqual({
      contextWindow: 262_144,
      maxTokens: 4_096,
    });
  });
});

describe("credentialModelSettings", () => {
  it("prefers the model's own settings over what was saved for the whole connection", () => {
    const saved = credential({
      maxTokens: 2_048,
      contextWindow: 100_000,
      modelSettings: { "glm-5.3-flashx": { images: true } },
    });
    expect(credentialModelSettings(saved, "glm-5.3-flashx")).toEqual({ images: true });
    expect(credentialModelSettings(saved, "glm-5.3")).toEqual({
      maxTokens: 2_048,
      contextWindow: 100_000,
    });
  });

  it("leaves out a response timeout the model takes from its connection", () => {
    const saved = credential({
      responseTimeoutMinutes: 10,
      modelSettings: { fitted: { responseTimeoutMinutes: 3 }, other: { images: true } },
    });
    expect(credentialModelSettings(saved, "fitted")).toEqual({ responseTimeoutMinutes: 3 });
    expect(credentialModelSettings(saved, "other")).toEqual({ images: true });
    expect(credentialModelSettings(saved, "unset")).toEqual({});
  });

  it("reads an OpenAI-compatible connection's older settings per model", () => {
    const saved = credential({
      provider: COMPATIBLE,
      reasoning: true,
      visionModelIds: ["vision"],
      maxImagesPerPrompt: 4,
    });
    expect(credentialModelSettings(saved, "vision")).toEqual({
      reasoning: true,
      images: true,
      maxImagesPerPrompt: 4,
    });
    expect(credentialModelSettings(saved, "text")).toEqual({
      reasoning: true,
      maxImagesPerPrompt: 4,
    });
  });
});

describe("modelHasOwnSettings", () => {
  it("counts a model whose only own setting is a response timeout", () => {
    expect(
      modelHasOwnSettings(
        credential({ modelSettings: { fitted: { responseTimeoutMinutes: 5 } } }),
        "fitted",
      ),
    ).toBe(true);
    expect(modelHasOwnSettings(credential({ modelSettings: { fitted: {} } }), "fitted")).toBe(
      false,
    );
  });
});

describe("modelSettingsFields", () => {
  it("starts unset fields from what the model already does, so a limit save keeps them", () => {
    const fields = modelSettingsFields({ maxTokens: 1_024 }, { images: true, reasoning: true });
    expect(fields).toMatchObject({ images: true, thinkingLevel: "medium" });
    expect(
      modelSettingsRequest({
        fields: { ...fields, maxTokens: "2048" },
        provider: "zai",
        entry: { live: true },
        followedThinkingLevel: fields.thinkingLevel,
      }),
    ).toEqual({
      status: "ready",
      settings: { maxTokens: 2_048, images: true, reasoning: true },
    });
    expect(modelSettingsFields({ images: false }, { images: true }).images).toBe(false);
  });

  it("shows the level a thinking model runs at, and off for one that does not think", () => {
    expect(modelSettingsFields({ reasoning: true, thinkingLevel: "max" }).thinkingLevel).toBe(
      "max",
    );
    expect(
      modelSettingsFields({ reasoning: true }, undefined, { level: "low" }).thinkingLevel,
    ).toBe("low");
    expect(modelSettingsFields({ reasoning: false }, { reasoning: true }).thinkingLevel).toBe(
      "off",
    );
    expect(modelSettingsFields({}).thinkingLevel).toBe("off");
  });

  it("shows only a level the picker offers, so saving a limit keeps what the model runs at", () => {
    const levels = ["low", "high"] as const;
    const shown = modelSettingsFields({ reasoning: true }, undefined, { level: "medium", levels });
    expect(shown.thinkingLevel).toBe("high");
    expect(
      modelSettingsFields({ reasoning: true, thinkingLevel: "max" }, undefined, {
        level: "medium",
        levels,
      }).thinkingLevel,
    ).toBe("high");
    const kept = modelSettingsFields({ reasoning: true }, undefined, { level: "low", levels });
    expect(
      modelSettingsRequest({
        fields: { ...kept, maxTokens: "2048" },
        provider: COMPATIBLE,
        entry: undefined,
      }),
    ).toMatchObject({ settings: { maxTokens: 2_048, reasoning: true, thinkingLevel: "low" } });
  });

  it("shows unset limits as empty fields", () => {
    expect(modelSettingsFields({ maxTokens: 1_024, images: true })).toEqual({
      ...fields,
      maxTokens: "1024",
      images: true,
    });
    expect(
      modelSettingsFields({ responseTimeoutMinutes: 5 }, undefined).responseTimeoutMinutes,
    ).toBe("5");
  });
});

describe("modelSettingsThinkingLevels", () => {
  it("shows the connection's saved effort only on its own model when Main overrides it", () => {
    const connection = credential({
      provider: COMPATIBLE,
      modelId: "main",
      thinkingLevel: "high",
      preferenceModelId: "saved",
      preferenceThinkingLevel: "low",
      modelDefaults: { main: { reasoning: true }, saved: { reasoning: true } },
    });
    expect(modelSettingsForm(connection, undefined, "main").fields.thinkingLevel).toBe("medium");
    expect(modelSettingsForm(connection, undefined, "saved").fields.thinkingLevel).toBe("low");
  });

  it("uses the chosen protocol's efforts while editing and follows the connection again on reset", () => {
    const connection = credential({
      provider: COMPATIBLE,
      apiProtocol: "responses",
      modelThinkingLevels: { a: ["low", "max"] },
      modelSettings: { a: { apiProtocol: "anthropic-messages", reasoning: true, maxTokens: 1024 } },
    });
    const saved = modelSettingsForm(connection, undefined, "a");
    expect(saved.fields.apiProtocol).toBe("anthropic-messages");
    expect(saved.fields.thinkingLevel).toBe("medium");
    expect(modelThinkingLevels(connection, undefined, "a")).not.toContain("max");
    const reset = modelSettingsForm(connection, undefined, "a", { apiProtocol: undefined });
    expect(reset.dirty).toBe(true);
    expect(reset.thinkingLevels).toEqual(["off", "low", "max"]);
    expect(reset.fields.thinkingLevel).toBe("max");
    expect(reset.request).toEqual({
      status: "ready",
      settings: { images: false, reasoning: true, maxTokens: 1024 },
    });
    const pinned = modelSettingsForm(connection, undefined, "a", { apiProtocol: "responses" });
    expect(pinned.request).toMatchObject({
      settings: { apiProtocol: "responses" },
    });
    connection.modelSettings!.a!.thinkingLevel = "max";
    const limited = modelSettingsForm(connection, undefined, "a", { maxTokens: "2048" });
    expect(limited.fields.thinkingLevel).toBe("high");
    expect(limited.request).toMatchObject({ settings: { thinkingLevel: "max" } });
  });

  it("offers off and every level the model could think at", () => {
    expect(modelSettingsThinkingLevels({}, undefined)).toEqual([
      "off",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(modelSettingsThinkingLevels({ apiProtocol: "anthropic-messages" }, undefined)).toEqual([
      "off",
      "minimal",
      "low",
      "medium",
      "high",
    ]);
    expect(
      modelSettingsThinkingLevels(
        {},
        { defaultCapabilities: { thinkingLevels: ["off", "low", "high", "max"] } },
      ),
    ).toEqual(["off", "low", "high", "max"]);
    expect(modelSettingsThinkingLevels({}, { thinkingLevels: ["low", "high"] })).toEqual([
      "off",
      "low",
      "high",
    ]);
  });
});

describe("savedThinkingLevel", () => {
  it("takes the model's own level, else its connection's for that model, ignoring unknown ones", () => {
    const connection = { modelId: "served", thinkingLevel: "high" };
    expect(savedThinkingLevel("max", connection, "served")).toBe("max");
    expect(savedThinkingLevel(undefined, connection, "served")).toBe("high");
    expect(savedThinkingLevel(undefined, connection, "other")).toBeNull();
    expect(
      savedThinkingLevel(undefined, { ...connection, thinkingLevel: "turbo" }, "served"),
    ).toBeNull();
  });
});

describe("modelDefaultThinkingLevel", () => {
  it("prefers the model's own level, then the connection's for its own model, then medium", () => {
    const own = credential({
      provider: COMPATIBLE,
      modelId: "thinker",
      thinkingLevel: "low",
      modelSettings: { thinker: { reasoning: true, thinkingLevel: "max" } },
    });
    expect(modelDefaultThinkingLevel(own, "thinker")).toBe("max");
    expect(modelDefaultThinkingLevel({ ...own, modelSettings: undefined }, "thinker")).toBe("low");
    expect(modelDefaultThinkingLevel(own, "other")).toBe("medium");
    expect(modelDefaultThinkingLevel(credential(), "other")).toBe("medium");
    expect(modelDefaultThinkingLevel(undefined, null)).toBe("medium");
  });

  it("names the level the runtime moves the default to when the model lacks it", () => {
    expect(modelDefaultThinkingLevel(undefined, "thinker", ["high"])).toBe("high");
  });
});

describe("responseTimeoutChoices", () => {
  it("offers the usual minutes and keeps an unusual saved value", () => {
    expect(responseTimeoutChoices()).toEqual([1, 3, 5, 10, 20, 30, 60]);
    expect(responseTimeoutChoices(5)).toEqual([1, 3, 5, 10, 20, 30, 60]);
    expect(responseTimeoutChoices(7)).toEqual([1, 3, 5, 7, 10, 20, 30, 60]);
    expect(responseTimeoutChoices(61)).toEqual([1, 3, 5, 10, 20, 30, 60]);
    expect(responseTimeoutChoices(null)).toEqual([1, 3, 5, 10, 20, 30, 60]);
  });
});

describe("modelSettingsRequest", () => {
  const live = { live: true as const, contextWindow: 128_000, maxTokens: 16_000 };

  it("saves empty fields as the model card's values", () => {
    expect(modelSettingsRequest({ fields, provider: "zai", entry: {} })).toEqual({
      status: "ready",
      settings: {},
    });
  });

  it("saves a response timeout only when set, and clears it when empty", () => {
    expect(
      modelSettingsRequest({
        fields: { ...fields, responseTimeoutMinutes: " 15 " },
        provider: "zai",
        entry: {},
      }),
    ).toEqual({ status: "ready", settings: { responseTimeoutMinutes: 15 } });
    expect(
      modelSettingsRequest({
        fields: { ...fields, responseTimeoutMinutes: "" },
        provider: "zai",
        entry: {},
      }),
    ).toEqual({ status: "ready", settings: {} });
    for (const invalid of ["0", "61", "1.5", "abc"])
      expect(
        modelSettingsRequest({
          fields: { ...fields, responseTimeoutMinutes: invalid },
          provider: "zai",
          entry: {},
        }),
      ).toEqual({ status: "invalid", field: "responseTimeoutMinutes" });
  });

  it("saves a model that does not think without a level", () => {
    expect(modelSettingsRequest({ fields, provider: COMPATIBLE, entry: undefined })).toEqual({
      status: "ready",
      settings: { images: false, reasoning: false },
    });
  });

  it("saves capabilities only where they can be set, and an image limit wherever images are read", () => {
    const on = {
      ...fields,
      images: true,
      thinkingLevel: "max" as const,
      maxImagesPerPrompt: " 8 ",
    };
    expect(modelSettingsRequest({ fields: on, provider: "zai", entry: live })).toEqual({
      status: "ready",
      settings: { images: true, reasoning: true, thinkingLevel: "max", maxImagesPerPrompt: 8 },
    });
    expect(modelSettingsRequest({ fields: on, provider: "zai", entry: {} })).toEqual({
      status: "ready",
      settings: { maxImagesPerPrompt: 8 },
    });
  });

  it("names the field that is out of range", () => {
    expect(
      modelSettingsRequest({
        fields: { ...fields, contextWindow: "0" },
        provider: "zai",
        entry: live,
      }),
    ).toEqual({ status: "invalid", field: "contextWindow" });
    expect(
      modelSettingsRequest({
        fields: { ...fields, maxTokens: "1.5" },
        provider: "zai",
        entry: live,
      }),
    ).toEqual({ status: "invalid", field: "maxTokens" });
    expect(
      modelSettingsRequest({
        fields: { ...fields, images: true, maxImagesPerPrompt: "2000" },
        provider: "zai",
        entry: live,
      }),
    ).toEqual({ status: "invalid", field: "maxImagesPerPrompt" });
  });

  it("keeps the output below the context the model runs with", () => {
    expect(
      modelSettingsRequest({
        fields: { ...fields, contextWindow: "16000" },
        provider: "zai",
        entry: { contextWindow: 128000, maxTokens: 32000 },
      }),
    ).toEqual({ status: "invalid", field: "outputRoom" });
    expect(
      modelSettingsRequest({
        fields: { ...fields, maxTokens: "128000" },
        provider: "zai",
        entry: live,
      }),
    ).toEqual({ status: "invalid", field: "outputRoom" });
    expect(
      modelSettingsRequest({
        fields: { ...fields, contextWindow: "200000", maxTokens: "128000" },
        provider: "zai",
        entry: live,
      }),
    ).toMatchObject({ status: "ready", settings: { contextWindow: 200_000, maxTokens: 128_000 } });
  });
});

describe("connectionModels", () => {
  const catalog = [
    { provider: "zai", id: "a", label: "A" },
    { provider: "zai", id: "b", label: "B", credentialIds: ["other"] },
    { provider: "zai", id: "c", label: "C" },
    { provider: "zai", id: "custom", label: "Custom", placeholder: true },
    { provider: "elsewhere", id: "d", label: "D" },
  ];

  it("lists every served model with own settings first and respects credential restrictions", () => {
    expect(
      connectionModels(credential({ modelSettings: { c: { images: true }, a: {} } }), [
        ...catalog,
        { provider: "zai", id: "listed", label: "Listed", live: true as const },
      ]),
    ).toEqual([
      { id: "c", label: "C", settings: { images: true } },
      { id: "a", label: "A" },
      { id: "listed", label: "Listed" },
    ]);
  });

  it("lists every catalog model while older connection-wide limits apply", () => {
    expect(
      connectionModels(credential({ maxTokens: 4096 }), catalog).map((model) => model.id),
    ).toEqual(["a", "c"]);
  });

  it("serves and lists a catalog model even when it has no own settings", () => {
    expect(connectionModels(credential(), catalog)).toEqual([
      { id: "a", label: "A" },
      { id: "c", label: "C" },
    ]);
    expect(connectionServesModel(credential(), catalog, "a")).toBe(true);
    expect(connectionServesModel(credential(), catalog, "b")).toBe(false);
  });

  it("lists an OpenAI-compatible connection's enabled models", () => {
    expect(
      connectionModels(
        credential({
          provider: COMPATIBLE,
          modelId: "x",
          enabledModelIds: ["x", "y"],
          modelLabels: { x: "Fast Chat" },
        }),
        catalog,
      ),
    ).toEqual([
      { id: "x", label: "Fast Chat" },
      { id: "y", label: "y" },
    ]);
    expect(
      connectionModels(credential({ provider: COMPATIBLE, modelId: "x" }), catalog).map(
        (model) => model.id,
      ),
    ).toEqual(["x"]);
  });
});

describe("catalogEntryFor", () => {
  it("finds a model under any alias of its provider", () => {
    const catalog = [
      { provider: "zai", id: "glm-5.3" },
      { provider: "azure", id: "deployment" },
    ];
    expect(catalogEntryFor(catalog, "azure-openai-responses", "deployment")).toBe(catalog[1]);
    expect(catalogEntryFor(catalog, "zai", "missing")).toBeUndefined();
    expect(catalogEntryFor(catalog, "elsewhere", "glm-5.3")).toBeUndefined();
  });
});

describe("connection-specific live capabilities", () => {
  it("uses sibling defaults instead of another connection's overlay", () => {
    const entry = {
      images: true,
      reasoning: true,
      thinkingLevels: ["low", "high"] as const,
      defaultCapabilities: {
        images: false,
        reasoning: false,
        thinkingLevels: ["low", "high"] as ("low" | "high")[],
      },
    };
    const other = credential();
    expect(modelSettingsFields(credentialModelSettings(other, "live-model"), entry)).toMatchObject({
      images: false,
      thinkingLevel: "off",
    });
    expect(
      modelThinkingLevels(other, { ...entry, thinkingLevels: ["low", "high"] }, "live-model"),
    ).toEqual(["off"]);
    const customized = credential({ modelSettings: { "live-model": { reasoning: true } } });
    expect(
      modelThinkingLevels(customized, { ...entry, thinkingLevels: ["low", "high"] }, "live-model"),
    ).toEqual(["low", "high"]);
  });

  it("uses per-model thinking levels probed from a CLI connection", () => {
    const cli = credential({
      provider: "antigravity-cli",
      authKind: "cli",
      enabledModelIds: ["gemini-4-neon", "gemini-plain"],
      modelThinkingLevels: { "gemini-4-neon": ["low", "medium", "high", "xhigh"] },
    });
    expect(modelThinkingLevels(cli, undefined, "gemini-4-neon")).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    expect(modelThinkingLevels(cli, undefined, "gemini-plain")).toEqual([]);
    expect(modelSettingsThinkingLevels(cli, undefined, "gemini-4-neon")).toEqual([
      "off",
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
  });
});

describe("newestModelsFirst", () => {
  it("orders by the version in each id, keeping the catalog's order on ties", () => {
    const ids = [
      "gpt-5.6-luna",
      "gpt-5.6-sol",
      "gpt-6-astra",
      "gpt-6.1-sol",
      "claude-sonnet-4-20250514",
      "claude-opus-5-5",
      "gpt-4o-2024-08-06",
      "gpt-4.1",
      "llama-3-8b",
      "llama-3.1-8b",
      "unversioned",
    ].map((id) => ({ id }));
    expect(newestModelsFirst(ids).map((model) => model.id)).toEqual([
      "gpt-6.1-sol",
      "gpt-6-astra",
      "gpt-5.6-luna",
      "gpt-5.6-sol",
      "claude-opus-5-5",
      "gpt-4.1",
      "claude-sonnet-4-20250514",
      "gpt-4o-2024-08-06",
      "llama-3.1-8b",
      "llama-3-8b",
      "unversioned",
    ]);
  });
});
