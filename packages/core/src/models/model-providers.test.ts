import { describe, expect, it } from "vitest";
import { listSearch } from "../primitives/list-search.js";
import { buildModelPickerView, isRouterChoice } from "./model-picker-view.js";
import {
  botsWithOwnModel,
  canUseCompatibleModelAsDefault,
  chatModelChoices,
  clampCatalogThinkingLevel,
  collapseOlderModels,
  collapseVendorSections,
  compatibleModelRows,
  compatibleModelSearchText,
  connectableModelProviders,
  connectableProviderKey,
  connectedModelChoices,
  connectionForModelChoice,
  credentialForModel,
  filterModelChoices,
  groupModelChoices,
  latestModelChoices,
  newestModelsFirst,
  pickCatalogModelId,
  popularModelProvidersFirst,
  resolveSelectableModelId,
  savedCompatibleModelIds,
  spaceModelChoices,
  spacePolicySettings,
  toggleEnabledModelId,
} from "./model-providers.js";

it("counts only bots that pick both a provider and a model", () => {
  expect(
    botsWithOwnModel([
      { modelProvider: "anthropic", modelId: "claude-opus-5-5" },
      { modelProvider: null, modelId: null },
      { modelProvider: "openai-codex", modelId: null },
    ]),
  ).toHaveLength(1);
});

describe("popularModelProvidersFirst", () => {
  it("lists the popular providers in curated order first, then the rest by name", () => {
    const providers = [
      { id: "openai-compatible", name: "OpenAI-compatible" },
      { id: "azure", name: "Azure OpenAI" },
      { id: "google", name: "Google" },
      { id: "openai-compatible", name: "Ollama Cloud" },
      { id: "groq", name: "Groq" },
      { id: "openrouter", name: "OpenRouter" },
      { id: "openai-codex", name: "ChatGPT" },
    ];
    expect(
      popularModelProvidersFirst(
        providers,
        (provider) => provider.id,
        (provider) => provider.name,
      ).map((provider) => provider.name),
    ).toEqual([
      "ChatGPT",
      "OpenRouter",
      "Google",
      "Azure OpenAI",
      "Groq",
      "Ollama Cloud",
      "OpenAI-compatible",
    ]);
  });
});

describe("connectableModelProviders", () => {
  it("matches sign-up order with subscriptions first, split Anthropic options, and alphabetical rest", () => {
    const providers = connectableModelProviders([
      { provider: "azure", providerName: "Azure OpenAI", id: "gpt-4o", label: "GPT-4o" },
      { provider: "google", providerName: "Google", id: "gemini-pro", label: "Gemini Pro" },
      { provider: "openai", providerName: "OpenAI", id: "gpt-6", label: "GPT-6" },
      {
        provider: "openai-codex",
        providerName: "OpenAI Codex",
        subscriptionName: "ChatGPT subscription",
        auth: "oauth",
        signIn: "device-code",
        id: "gpt-6",
        label: "GPT-6",
      },
      {
        provider: "anthropic",
        providerName: "Anthropic",
        subscriptionName: "Claude subscription",
        auth: "both",
        signIn: "auth-url",
        id: "claude-opus",
        label: "Claude Opus",
      },
      { provider: "openrouter", providerName: "OpenRouter", id: "or-1", label: "OR 1" },
      {
        provider: "openai-compatible",
        providerName: "OpenAI-compatible",
        id: "custom",
        label: "Custom",
        endpointPresets: [{ name: "Ollama Cloud", baseUrl: "https://ollama.com/v1" }],
      },
      { provider: "amazon-bedrock", providerName: "Amazon Bedrock", id: "bed", label: "Bed" },
    ]);
    expect(providers.map((provider) => provider.name)).toEqual([
      "ChatGPT subscription",
      "Claude subscription",
      "OpenAI API",
      "Anthropic API",
      "OpenRouter",
      "Google",
      "Amazon Bedrock",
      "Azure OpenAI",
      "Ollama Cloud",
      "OpenAI-compatible",
    ]);
    expect(providers.slice(0, 4).map((provider) => provider.connectAuth)).toEqual([
      undefined,
      "sign-in",
      undefined,
      "key",
    ]);
    expect(new Set(providers.map(connectableProviderKey)).size).toBe(providers.length);
  });

  it("keeps a single plain Anthropic entry when sign-in is unavailable", () => {
    const providers = connectableModelProviders([
      { provider: "anthropic", providerName: "Anthropic", id: "claude", label: "Claude" },
      { provider: "openai", providerName: "OpenAI", id: "gpt-6", label: "GPT-6" },
    ]);
    expect(providers).toEqual([
      { id: "openai", name: "OpenAI" },
      { id: "anthropic", name: "Anthropic" },
    ]);
  });
});

describe("pickCatalogModelId", () => {
  const catalog = [
    { provider: "openrouter", id: "openai/gpt-6-luna" },
    { provider: "openrouter", id: "anthropic/claude-fable-5" },
    { provider: "openai-codex", id: "gpt-5.3-codex-spark" },
    { provider: "openai-codex", id: "gpt-6-luna" },
  ];

  it("returns the provider's first entry without a preferred id", () => {
    expect(pickCatalogModelId(catalog, "openai-codex", null)).toBe("gpt-5.3-codex-spark");
    expect(pickCatalogModelId(catalog, "openai-codex")).toBe("gpt-5.3-codex-spark");
  });

  it("uses a recommendation before catalog order, but preserves a saved choice", () => {
    const recommendedCatalog = [
      { provider: "provider-a", id: "first" },
      { provider: "provider-a", id: "recommended", recommended: true },
      { provider: "provider-b", id: "other", recommended: true },
    ];
    expect(pickCatalogModelId(recommendedCatalog, "provider-a")).toBe("recommended");
    expect(pickCatalogModelId(recommendedCatalog, "provider-a", "first")).toBe("first");
    expect(pickCatalogModelId(recommendedCatalog, "provider-a", "vendor/first")).toBe("first");
    expect(pickCatalogModelId(recommendedCatalog, "provider-a", "unavailable")).toBe("recommended");
    expect(pickCatalogModelId(recommendedCatalog, "provider-c")).toBe("");
    expect(
      pickCatalogModelId(
        recommendedCatalog.filter((entry) => !entry.recommended),
        "provider-a",
      ),
    ).toBe("first");
  });

  it("prefers an exact preferred id within the provider", () => {
    expect(pickCatalogModelId(catalog, "openai-codex", "gpt-6-luna")).toBe("gpt-6-luna");
    expect(pickCatalogModelId(catalog, "openrouter", "openai/gpt-6-luna")).toBe(
      "openai/gpt-6-luna",
    );
  });

  it("matches the preferred id's basename across vendor prefixes", () => {
    expect(pickCatalogModelId(catalog, "openai-codex", "openai/gpt-6-luna")).toBe("gpt-6-luna");
  });

  it("ignores a preferred id that belongs to another provider only", () => {
    expect(pickCatalogModelId(catalog, "openai-codex", "openai/gpt-6-astra")).toBe(
      "gpt-5.3-codex-spark",
    );
    expect(pickCatalogModelId(catalog, "openai-codex", "anthropic/claude-fable-5")).toBe(
      "gpt-5.3-codex-spark",
    );
  });

  it("returns an empty string for an unknown provider", () => {
    expect(pickCatalogModelId(catalog, "nope", "openai/gpt-6-luna")).toBe("");
  });
});

describe("clampCatalogThinkingLevel", () => {
  it("keeps a level the model supports and drops the default", () => {
    expect(clampCatalogThinkingLevel("high", ["low", "medium", "high"])).toBe("high");
    expect(clampCatalogThinkingLevel(null, ["high"])).toBeNull();
    expect(clampCatalogThinkingLevel("off", ["off", "high"])).toBeNull();
  });

  it("clamps an unsupported level to the nearest supported effort", () => {
    expect(clampCatalogThinkingLevel("xhigh", ["minimal", "low", "medium", "high"])).toBe("high");
    expect(clampCatalogThinkingLevel("minimal", ["high", "xhigh"])).toBe("high");
  });

  it("resets when the model cannot think", () => {
    expect(clampCatalogThinkingLevel("high", ["off"])).toBeNull();
    expect(clampCatalogThinkingLevel("high", [])).toBeNull();
  });

  it("keeps a concrete level when the model is outside the catalog", () => {
    expect(clampCatalogThinkingLevel("high", undefined)).toBe("high");
  });
});

describe("connected model choices", () => {
  const deepseek = [
    {
      provider: "deepseek",
      providerName: "DeepSeek",
      id: "deepseek-flash",
      label: "DeepSeek V4.1 Flash",
    },
    {
      provider: "deepseek",
      providerName: "DeepSeek",
      id: "deepseek-v4-pro",
      label: "DeepSeek V4 Pro",
    },
  ];

  it("submits API model ids and keeps display labels out of the value", () => {
    const choices = connectedModelChoices(
      [{ provider: "deepseek", label: "DeepSeek", modelId: "DeepSeek-V4.1-Flash" }],
      deepseek,
    );
    expect(choices.map((choice) => choice.modelId)).toEqual(["deepseek-flash", "deepseek-v4-pro"]);
    expect(choices.map((choice) => choice.key)).toEqual([
      "deepseek::deepseek-flash",
      "deepseek::deepseek-v4-pro",
    ]);
    for (const choice of choices) {
      expect(choice.modelId).not.toBe(choice.label);
      expect(choice.modelId).not.toMatch(/DeepSeek/);
    }
    expect(choices.map((choice) => choice.label)).toEqual([
      "DeepSeek V4.1 Flash (DeepSeek)",
      "DeepSeek V4 Pro (DeepSeek)",
    ]);
  });

  it("carries whether a catalog model reads images, and leaves custom ids unknown", () => {
    const catalog = [
      { provider: "openrouter", id: "text-only", label: "Text Only", images: false },
      { provider: "openrouter", id: "sees", label: "Sees", images: true },
      { provider: "openrouter", id: "unknown", label: "Unknown" },
      { provider: "other", id: "custom", label: "Other provider", images: false },
      {
        provider: "openrouter",
        id: "placeholder",
        label: "Placeholder",
        placeholder: true,
        images: false,
      },
    ];
    const choices = connectedModelChoices(
      [{ provider: "openrouter", label: "OpenRouter" }],
      catalog,
    );
    expect(choices.map((choice) => choice.images)).toEqual([false, true, undefined]);
    const enabled = connectedModelChoices(
      [
        {
          provider: "openrouter",
          label: "OpenRouter",
          enabledModelIds: ["text-only", "sees", "unknown", "custom", "placeholder"],
        },
      ],
      catalog,
    );
    expect(enabled.map((choice) => choice.images)).toEqual([
      false,
      true,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it("follows an OpenAI-compatible model's own image setting over the catalog", () => {
    const choices = connectedModelChoices(
      [
        {
          provider: "openai-compatible",
          label: "Server",
          enabledModelIds: ["declared", "custom", "unset"],
          modelSettings: { declared: { images: false }, custom: { images: false } },
        },
      ],
      [{ provider: "openai-compatible", id: "declared", label: "Declared", images: true }],
    );
    expect(choices.map((choice) => choice.images)).toEqual([false, false, undefined]);
  });

  it("rewrites a catalog id that is only a display label", () => {
    const choices = connectedModelChoices(
      [{ provider: "deepseek", label: "DeepSeek", modelId: "deepseek-flash" }],
      [
        {
          provider: "deepseek",
          providerName: "DeepSeek",
          id: "DeepSeek-V4.1-Flash",
          label: "DeepSeek V4.1 Flash",
        },
        ...deepseek.slice(1),
      ],
    );
    expect(choices.map((choice) => choice.modelId)).toEqual(["deepseek-flash", "deepseek-v4-pro"]);
  });

  it("keeps a custom model id that is not a catalog label", () => {
    expect(
      connectedModelChoices(
        [{ provider: "deepseek", label: "DeepSeek", modelId: "my-finetune" }],
        deepseek,
      ),
    ).toEqual([
      {
        key: "deepseek::my-finetune",
        provider: "deepseek",
        modelId: "my-finetune",
        label: "my-finetune (DeepSeek)",
        providerLabel: "DeepSeek",
        modelLabel: "my-finetune",
      },
    ]);
  });

  it("labels custom models by name while keeping their selection keys and ids", () => {
    const choices = connectedModelChoices(
      [
        {
          provider: "openai-compatible",
          label: "Local server",
          modelId: "alpha",
          enabledModelIds: ["alpha", "beta"],
          modelLabels: { alpha: "Fast Chat" },
        },
      ],
      [],
    );
    expect(choices).toMatchObject([
      {
        key: "openai-compatible::alpha",
        modelId: "alpha",
        modelLabel: "Fast Chat",
        label: "Fast Chat (Local server)",
      },
      { key: "openai-compatible::beta", modelId: "beta", modelLabel: "beta" },
    ]);
  });

  it("finds a server title using the spaces shown in the picker", () => {
    const labels = { alpha: "Local   Chat" };
    const choices = connectedModelChoices(
      [{ provider: "openai-compatible", label: "Server", modelId: "alpha", modelLabels: labels }],
      [],
    );
    expect(filterModelChoices(choices, "Local Chat").map((choice) => choice.modelId)).toEqual([
      "alpha",
    ]);
    expect(
      listSearch(["alpha"], "Local Chat", { text: (id) => compatibleModelSearchText(labels, id) })
        .visible,
    ).toEqual(["alpha"]);
  });

  it("reserves folded connection names when numbering duplicate headings", () => {
    const servers = ["Lab", "Lab", "Lab, 2", "Lab (3)", "Lab, 3"].map((label, i) => ({
      id: String(i),
      label,
      provider: "openai-compatible",
      enabledModelIds: [String(i)],
      modelLabels: { [i]: "Chat" },
    }));
    const choices = connectedModelChoices(servers, []);
    expect(new Set(choices.map((choice) => choice.label)).size).toBe(servers.length);
  });

  it("uses the enabled server for routines even when the Space still pins another one", () => {
    const provider = "openai-compatible";
    const servers = [
      {
        id: "main",
        provider,
        label: "Main",
        preferenceRank: 0,
        modelId: "shared",
        preferenceModelId: "other",
        enabledModelIds: ["shared", "other"],
        displayOnlyModelId: "shared",
      },
      {
        id: "active",
        provider,
        label: "Active",
        enabledModelIds: ["shared"],
        modelLabels: { shared: "Fast" },
      },
    ];
    const choice = { provider, modelId: "shared" };
    const inactive = servers.slice(0, 1);
    expect(connectionForModelChoice(inactive, choice)).toBeUndefined();
    expect(connectedModelChoices(inactive, []).map((row) => row.modelId)).toEqual(["other"]);
    expect(connectionForModelChoice(servers, choice)?.id).toBe("active");
    expect(connectionForModelChoice(servers, { ...choice, credentialId: "main" })?.id).toBe("main");
    expect(connectedModelChoices(servers, []).find((row) => row.modelId === "shared")?.label).toBe(
      "Fast (Active)",
    );
  });

  it("distinguishes same-named routine choices without pinning a connection", () => {
    const credentials = ["alpha", "beta"].map((id) => ({
      id: `server-${id}`,
      provider: "openai-compatible",
      label: "Local",
      enabledModelIds: [id],
      modelLabels: { [id]: "Chat" },
    }));
    const choices = connectedModelChoices(credentials, []);
    expect(choices).toMatchObject([
      { key: "openai-compatible::alpha", label: "Chat (Local)", providerLabel: "Local" },
      { key: "openai-compatible::beta", label: "Chat (Local, 2)", providerLabel: "Local (2)" },
    ]);
    expect(choices.every((choice) => !choice.credentialId)).toBe(true);
  });

  it("uses the serving connection's name and preserves colons in server labels", () => {
    const credentials = ["Other", "Fast Chat: Preview"].map((name, index) => ({
      id: String(index),
      label: `Server ${index}`,
      provider: "openai-compatible",
      enabledModelIds: ["shared"],
      preferenceRank: 1 - index,
      modelLabels: { shared: name },
    }));
    const choices = connectedModelChoices(credentials, []);
    expect(choices).toMatchObject([
      { modelLabel: "Fast Chat: Preview", providerLabel: "Server 1" },
    ]);
    expect(groupModelChoices(choices, "")[0]?.data[0]?.title).toBe("Fast Chat: Preview");
  });

  it("offers one choice per enabled model id on a compatible connection", () => {
    const choices = connectedModelChoices(
      [
        {
          provider: "openai-compatible",
          label: "Local server",
          modelId: "alpha",
          enabledModelIds: ["alpha", "beta", "gamma", "beta"],
        },
      ],
      deepseek,
    );
    expect(choices).toEqual(
      ["alpha", "beta", "gamma"].map((id) => ({
        key: `openai-compatible::${id}`,
        provider: "openai-compatible",
        modelId: id,
        label: `${id} (Local server)`,
        providerLabel: "Local server",
        modelLabel: id,
      })),
    );
  });

  it("finds a credential by enabled model id or by its default model", () => {
    const compatible = {
      provider: "openai-compatible",
      label: "Local server",
      modelId: "alpha",
      enabledModelIds: ["alpha", "beta"],
    };
    const legacy = { provider: "deepseek", label: "DeepSeek", modelId: "my-finetune" };
    const credentials = [legacy, compatible];
    expect(credentialForModel(credentials, "openai-compatible", "beta")).toBe(compatible);
    expect(credentialForModel(credentials, "openai-compatible", "alpha")).toBe(compatible);
    expect(credentialForModel(credentials, "deepseek", "my-finetune")).toBe(legacy);
    expect(credentialForModel(credentials, "openai-compatible", "delta")).toBeUndefined();
    expect(credentialForModel(credentials, "deepseek", "beta")).toBeUndefined();
    expect(credentialForModel(credentials, null, "alpha")).toBeUndefined();
  });

  it("prefers a matching space model over a newer enabled match", () => {
    const newer = {
      provider: "openai-compatible",
      label: "Newer",
      modelId: null,
      enabledModelIds: ["Y"],
      thinkingLevels: ["off"],
    };
    const owner = {
      provider: "openai-compatible",
      label: "Owner",
      modelId: "Y",
      enabledModelIds: ["Y"],
      thinkingLevels: ["off", "high"],
    };
    expect(credentialForModel([newer, owner], "openai-compatible", "Y")).toBe(owner);
    const preferred = { ...owner, modelId: "X", isDefault: true };
    expect(credentialForModel([newer, preferred], "openai-compatible", "Y")).toBe(preferred);
  });

  it("uses server preference order without changing stable enabled-connection order", () => {
    const newest = {
      provider: "openai-compatible",
      label: "Newest",
      modelId: "Y",
      preferenceRank: 2,
      enabledModelIds: ["Y", "Z"],
    };
    const preferred = { ...newest, label: "Preferred", preferenceRank: 1 };
    const legacy = {
      provider: "openai-compatible",
      label: "Legacy",
      modelId: "X",
      isDefault: true,
      preferenceRank: 0,
    };
    const credentials = [newest, preferred, legacy];
    expect(credentialForModel(credentials, "openai-compatible", "Y")).toBe(preferred);
    expect(credentialForModel(credentials, "openai-compatible", "Z")).toBe(newest);
    expect(credentialForModel(credentials, "openai-compatible", "X")).toBe(legacy);
  });

  it("uses enabled connections before a legacy fallback for every choice", () => {
    const legacy = {
      provider: "openai-compatible",
      label: "Legacy",
      modelId: "X",
      isDefault: true,
    };
    const listed = { provider: "openai-compatible", label: "Listed", enabledModelIds: ["Y"] };
    expect(credentialForModel([listed, legacy], "openai-compatible", "Y")).toBe(listed);
    expect(credentialForModel([legacy], "openai-compatible", "Y")).toBe(legacy);
  });

  it("resolves a saved display label to the API id used on save", () => {
    expect(resolveSelectableModelId(deepseek, "deepseek", "DeepSeek-V4.1-Flash")).toBe(
      "deepseek-flash",
    );
    expect(resolveSelectableModelId(deepseek, "deepseek", "DeepSeek-V4-Pro")).toBe(
      "deepseek-v4-pro",
    );
    expect(resolveSelectableModelId(deepseek, "deepseek", "deepseek-v4-pro")).toBe(
      "deepseek-v4-pro",
    );
    expect(resolveSelectableModelId(deepseek, "deepseek", "my-finetune")).toBe("my-finetune");
  });
});

describe("chat model choices", () => {
  const connected = [
    {
      key: "openrouter::anthropic/claude-sonnet",
      provider: "openrouter",
      modelId: "anthropic/claude-sonnet",
      label: "Claude Sonnet (OpenRouter)",
    },
    {
      key: "openrouter::openai/gpt-mini",
      provider: "openrouter",
      modelId: "openai/gpt-mini",
      label: "GPT Mini (OpenRouter)",
    },
  ];

  it("puts a model in use that no connection offers first, then the rest", () => {
    expect(chatModelChoices(connected, "openai::retired-model")).toEqual([
      {
        key: "openai::retired-model",
        label: "retired-model",
        provider: "openai",
        modelId: "retired-model",
      },
      ...connected,
    ]);
    expect(chatModelChoices(connected, connected[1]!.key)).toEqual(connected);
  });

  it("matches the label, model id, or provider, ignoring case", () => {
    const choices = chatModelChoices(connected, "");
    expect(filterModelChoices(choices, "  SONNET ").map((choice) => choice.key)).toEqual([
      "openrouter::anthropic/claude-sonnet",
    ]);
    expect(filterModelChoices(choices, "openai/").map((choice) => choice.key)).toEqual([
      "openrouter::openai/gpt-mini",
    ]);
    expect(
      filterModelChoices([{ key: "openrouter::x", label: "X", provider: "openrouter" }], "router"),
    ).toHaveLength(1);
    expect(
      filterModelChoices(
        [
          {
            key: "cloudflare-ai-gateway::x",
            label: "X",
            provider: "cloudflare-ai-gateway",
            providerLabel: "Cloudflare AI Gateway",
          },
        ],
        "AI Gateway",
      ),
    ).toHaveLength(1);
    expect(
      filterModelChoices(
        [{ key: "google", label: "Google", providerLabel: "All providers" }],
        "all",
      ),
    ).toEqual([]);
    expect(filterModelChoices(choices, "gemini")).toEqual([]);
    expect(filterModelChoices(choices, " ")).toBe(choices);
  });
});

describe("openai-compatible model rows", () => {
  const saved = { baseUrl: "http://127.0.0.1:8000/v1", enabledModelIds: ["a", "b"] };

  it("keeps the saved list only for the saved endpoint", () => {
    expect(savedCompatibleModelIds(saved, " http://127.0.0.1:8000/v1 ")).toEqual(["a", "b"]);
    expect(savedCompatibleModelIds(saved, "http://other.test/v1")).toEqual([]);
    expect(savedCompatibleModelIds({ baseUrl: saved.baseUrl }, saved.baseUrl)).toEqual([]);
    expect(savedCompatibleModelIds(undefined, saved.baseUrl)).toEqual([]);
  });

  it("compares endpoints the way the server stores them", () => {
    expect(savedCompatibleModelIds(saved, "http://127.0.0.1:8000/v1/")).toEqual(["a", "b"]);
    expect(savedCompatibleModelIds(saved, "http://127.0.0.1:8000")).toEqual(["a", "b"]);
    expect(savedCompatibleModelIds(saved, "http://127.0.0.2:8000/v1")).toEqual([]);
  });

  it("treats half-typed text as a different endpoint without throwing", () => {
    expect(savedCompatibleModelIds(saved, "http://")).toEqual([]);
    expect(savedCompatibleModelIds(saved, "127.0.0.1:80")).toEqual([]);
    expect(savedCompatibleModelIds({ ...saved, baseUrl: "not a url" }, " not a url ")).toEqual([
      "a",
      "b",
    ]);
  });

  it("lists saved, ticked and probed ids once each, in that order", () => {
    expect(compatibleModelRows(["a", "b"], ["b", "c"], ["d", "a"])).toEqual(["a", "b", "c", "d"]);
  });

  it("ticks and unticks an id without duplicates", () => {
    expect(toggleEnabledModelId(["a"], "b", true)).toEqual(["a", "b"]);
    expect(toggleEnabledModelId(["a", "b"], "b", true)).toEqual(["a", "b"]);
    expect(toggleEnabledModelId(["a", "b"], "a", false)).toEqual(["b"]);
  });

  it("allows a default only from a saved list, and any default when the list is unread", () => {
    expect(canUseCompatibleModelAsDefault(["a", "b"], "b")).toBe(true);
    expect(canUseCompatibleModelAsDefault(["a"], "b")).toBe(false);
    expect(canUseCompatibleModelAsDefault(undefined, "b")).toBe(true);
  });
});

it("offers Azure catalog models for a credential saved with the old provider id", () => {
  const catalog = [{ provider: "azure", id: "gpt-4o", label: "GPT-4o" }];
  const choices = connectedModelChoices(
    [{ provider: "azure-openai-responses", label: "Azure", modelId: "gpt-4o" }],
    catalog,
  );
  expect(choices).toMatchObject([{ key: "azure::gpt-4o", provider: "azure", modelId: "gpt-4o" }]);
  expect(pickCatalogModelId(catalog, "azure-openai-responses", "gpt-4o")).toBe("gpt-4o");
});

describe("groupModelChoices order", () => {
  const entry = (id: string) => ({
    provider: "zai",
    providerName: "Z.AI",
    id,
    label: id.toUpperCase(),
  });

  it("lists a provider's newest models first", () => {
    const connected = connectedModelChoices(
      [{ provider: "zai", label: "Z.AI" }],
      [entry("glm-4.5"), entry("glm-5"), entry("glm-4.6")],
    );
    const sections = groupModelChoices(chatModelChoices(connected, ""), "");
    expect(sections[0]?.data.map((choice) => choice.modelId)).toEqual([
      "glm-5",
      "glm-4.6",
      "glm-4.5",
    ]);
  });

  it("preserves catalog order when the credential declares it", () => {
    const catalog = [entry("glm-4.5"), entry("glm-5"), entry("glm-4.6")];
    const connected = connectedModelChoices(
      [{ provider: "zai", label: "Local", modelId: "glm-5", preserveModelOrder: true }],
      catalog,
    );
    expect(groupModelChoices(connected, "")[0]?.data.map((choice) => choice.modelId)).toEqual([
      "glm-4.5",
      "glm-5",
      "glm-4.6",
    ]);
  });

  it("keeps a compatible endpoint's models in the order they were enabled", () => {
    const connected = connectedModelChoices(
      [
        {
          provider: "custom-endpoint",
          preserveModelOrder: true,
          label: "Local",
          enabledModelIds: ["model-1", "model-3", "model-2"],
        },
      ],
      [],
    );
    expect(groupModelChoices(connected, "")[0]?.data.map((choice) => choice.modelId)).toEqual([
      "model-1",
      "model-3",
      "model-2",
    ]);
  });
});

describe("latestModelChoices", () => {
  const connected = connectedModelChoices(
    [{ provider: "openrouter", label: "OpenRouter" }],
    [
      "anthropic/claude-sonnet-4.5",
      "anthropic/claude-opus-4.5",
      "anthropic/claude-sonnet-5.5",
      "anthropic/claude-sonnet-4-5-20250929",
      "anthropic/claude-sonnet-latest",
      "anthropic/claude-opus-5.5",
      "anthropic/claude-haiku-5.5",
    ].map((id) => ({ provider: "openrouter", providerName: "OpenRouter", id, label: id })),
  );
  const section = groupModelChoices(connected, "")[0]!.data;
  const ids = (choices: readonly { modelId?: string }[]) => choices.map((c) => c.modelId);

  it("keeps the newest model of each family and puts the rest behind it", () => {
    const { latest, older } = latestModelChoices(section, "");
    expect(ids(latest)).toEqual([
      "anthropic/claude-sonnet-5.5",
      "anthropic/claude-opus-5.5",
      "anthropic/claude-haiku-5.5",
    ]);
    expect(ids(older)).toEqual([
      "anthropic/claude-sonnet-4.5",
      "anthropic/claude-opus-4.5",
      "anthropic/claude-sonnet-4-5-20250929",
      "anthropic/claude-sonnet-latest",
    ]);
  });

  it("finds the family behind dates with separators or before a release tag", () => {
    const connected = connectedModelChoices(
      [{ provider: "openai", label: "OpenAI" }],
      ["gpt-5", "gpt-4-1106-preview", "gpt-4o", "gpt-4o-2024-08-06"].map((id) => ({
        provider: "openai",
        providerName: "OpenAI",
        id,
        label: id,
      })),
    );
    const { latest } = latestModelChoices(groupModelChoices(connected, "")[0]!.data, "");
    expect(ids(latest)).toEqual(["gpt-5", "gpt-4o"]);
  });

  it("keeps each size of one release", () => {
    const sizes = ["gpt-oss-120b", "gpt-oss-20b"].map((modelId) => ({
      key: `openai::${modelId}`,
      label: modelId,
      provider: "openai",
      providerLabel: "OpenAI",
      modelId,
    }));
    expect(ids(latestModelChoices(sizes, "").latest)).toEqual(["gpt-oss-120b", "gpt-oss-20b"]);
  });

  it("keeps each decimal size of one release", () => {
    const sizes = [
      "qwen2.5:0.5b",
      "qwen2.5:1.5b",
      "Qwen2.5-0.5B-Instruct",
      "Qwen2.5-1.5B-Instruct",
    ];
    const choices = sizes.map((modelId) => ({
      key: `local::${modelId}`,
      label: modelId,
      provider: "local",
      providerLabel: "Local",
      modelId,
    }));
    expect(ids(latestModelChoices(choices, "").latest)).toEqual(sizes);
  });

  it("keeps the newest snapshot of one version whatever the order", () => {
    const snapshots = ["gpt-4o-2024-08-06", "gpt-4o-2024-11-20", "gpt-4.1"].map((modelId) => ({
      key: `openai::${modelId}`,
      label: modelId,
      provider: "openai",
      providerLabel: "OpenAI",
      modelId,
    }));
    expect(ids(latestModelChoices(snapshots, "").latest)).toEqual(["gpt-4o-2024-11-20", "gpt-4.1"]);
  });

  it("reads month and day numbers as a snapshot's date, not its version", () => {
    const snapshots = [
      "gemini-2.5-pro-preview-05-06",
      "gemini-2.5-pro",
      "command-r-08-2024",
      "command-r",
    ].map((modelId) => ({
      key: `vendor::${modelId}`,
      label: modelId,
      provider: "vendor",
      providerLabel: "Vendor",
      modelId,
    }));
    expect(ids(latestModelChoices(snapshots, "").latest)).toEqual(["gemini-2.5-pro", "command-r"]);
  });

  it("keeps models that differ by vendor path or local tag", () => {
    const models = [
      "vendor-a/chat-5",
      "vendor-b/chat-5",
      "llama3.1:8b-instruct-q8_0",
      "llama3.1:8b-instruct-q4_0",
    ];
    const choices = models.map((modelId) => ({
      key: `local::${modelId}`,
      label: modelId,
      provider: "local",
      providerLabel: "Local",
      modelId,
    }));
    expect(ids(latestModelChoices(choices, "").latest)).toEqual(models);
  });

  const vendorModels = (modelIds: string[]) =>
    modelIds.map((modelId) => ({
      key: `vendor::${modelId}`,
      label: modelId,
      provider: "vendor",
      providerLabel: "Vendor",
      modelId,
    }));

  it("orders month-year snapshots by year", () => {
    const models = vendorModels(["command-r-12-2023", "command-r-08-2024"]);
    expect(ids(latestModelChoices(models, "").latest)).toEqual(["command-r-08-2024"]);
  });

  it("keeps a stable alias over its preview and snapshots", () => {
    const models = vendorModels([
      "gemini-2.0-flash-exp",
      "gemini-2.0-flash-001",
      "gemini-2.0-flash",
    ]);
    expect(ids(latestModelChoices(models, "").latest)).toEqual(["gemini-2.0-flash"]);
  });

  it("reads the version before a full date", () => {
    const models = vendorModels([
      "gpt-4.1",
      "gpt-5-2025-08-07",
      "o1-preview-2024-09-12",
      "o1-2024-12-17",
    ]);
    expect(ids(latestModelChoices(models, "").latest)).toEqual([
      "gpt-5-2025-08-07",
      "o1-2024-12-17",
    ]);
  });

  it("keeps an older selected model in view", () => {
    const { latest } = latestModelChoices(section, "openrouter::anthropic/claude-opus-4.5");
    expect(ids(latest)).toContain("anthropic/claude-opus-4.5");
  });

  it("collapses tilde auto-update aliases, routing tags, experimental, and specialized variants", () => {
    const noisy = vendorModels([
      "anthropic/claude-haiku-5.5",
      "anthropic/claude-opus-5.5",
      "~anthropic/claude-haiku-latest",
      "~anthropic/claude-opus-latest",
      "google/gemma-4-26b-a4b-it",
      "google/gemma-4-26b-a4b-it:free",
      "deepseek/deepseek-v4.1-flash",
      "deepseek/deepseek-v4-flash-vision-exp",
      "openai/gpt-6.2-astra",
      "openai/gpt-6.2-astra-healthcare",
    ]);
    const { latest, older } = latestModelChoices(noisy, "", { limit: 10 });
    expect(ids(latest)).toEqual([
      "anthropic/claude-haiku-5.5",
      "anthropic/claude-opus-5.5",
      "google/gemma-4-26b-a4b-it",
      "deepseek/deepseek-v4.1-flash",
      "openai/gpt-6.2-astra",
    ]);
    expect(ids(older)).toContain("~anthropic/claude-haiku-latest");
    expect(ids(older)).toContain("google/gemma-4-26b-a4b-it:free");
    expect(ids(older)).toContain("deepseek/deepseek-v4-flash-vision-exp");
    expect(ids(older)).toContain("openai/gpt-6.2-astra-healthcare");
  });

  it("caps each section at four models while keeping the selected model visible", () => {
    const many = vendorModels([
      "openai/gpt-6.2-astra",
      "openai/gpt-6.2-sol",
      "openai/gpt-6.1-terra",
      "openai/gpt-6-luna",
      "openai/gpt-5.5",
      "openai/gpt-5.4-mini",
    ]);
    const { latest, older } = latestModelChoices(many, "vendor::openai/gpt-5.4-mini");
    expect(ids(latest)).toEqual([
      "openai/gpt-6.2-astra",
      "openai/gpt-6.2-sol",
      "openai/gpt-6.1-terra",
      "openai/gpt-5.4-mini",
    ]);
    expect(ids(older)).toEqual(["openai/gpt-6-luna", "openai/gpt-5.5"]);
  });

  it("ignores parameter sizes and snapshot dates when sorting newest models first", () => {
    const sorted = newestModelsFirst(
      [
        "openai/gpt-oss-120b",
        "mistralai/mistral-small-2603",
        "deep-research-max-preview-04-2026",
        "openai/gpt-6.2-astra",
        "google/gemini-4-argon",
      ].map((id) => ({ id })),
    );
    expect(sorted.map((entry) => entry.id)).toEqual([
      "openai/gpt-6.2-astra",
      "google/gemini-4-argon",
      "openai/gpt-oss-120b",
      "mistralai/mistral-small-2603",
      "deep-research-max-preview-04-2026",
    ]);
  });
});

describe("collapseVendorSections", () => {
  it("keeps featured makers up front, holds long-tail aggregator vendors, and preserves direct providers", () => {
    const section = (provider: string, heading: string, modelId: string) => ({
      key: `provider:${heading}`,
      heading,
      data: [
        {
          key: `${provider}::${modelId}`,
          label: `${heading} ${modelId}`,
          provider,
          providerLabel: provider,
          modelId,
        },
      ],
    });
    const sections = [
      section("anthropic", "Anthropic", "claude-opus-5-5"),
      section("openrouter", "AionLabs (OpenRouter)", "aion/aion-1"),
      section("openrouter", "Elorian (OpenRouter)", "elorian/elo-1"),
      section("openrouter", "Anthropic (OpenRouter)", "anthropic/claude-opus-5.5"),
      section("openrouter", "OpenAI (OpenRouter)", "openai/gpt-6.2-astra"),
      section("openrouter", "Google (OpenRouter)", "google/gemini-4-argon"),
      section("openrouter", "DeepSeek (OpenRouter)", "deepseek/deepseek-v4.1-flash"),
      section("openrouter", "MoonshotAI (OpenRouter)", "moonshotai/kimi-k3.1-pro"),
      section("openrouter", "SpaceXSI (OpenRouter)", "x-ai/grok-4.20"),
      section("openrouter", "xAI (OpenRouter)", "~x-ai/grok-latest"),
      section("openrouter", "RadixArk (OpenRouter)", "radixark/daisyrose-27b"),
    ];
    const collapsed = collapseVendorSections(sections, "openrouter::radixark/daisyrose-27b", false);
    expect(collapsed.collapsed).toBe(true);
    expect(collapsed.sections.map((s) => s.heading)).toEqual([
      "Anthropic",
      "Anthropic (OpenRouter)",
      "OpenAI (OpenRouter)",
      "Google (OpenRouter)",
      "DeepSeek (OpenRouter)",
      "SpaceXSI (OpenRouter)",
      "MoonshotAI (OpenRouter)",
      "RadixArk (OpenRouter)",
    ]);
    const expanded = collapseVendorSections(sections, "", true);
    expect(expanded.collapsed).toBe(false);
    expect(expanded.sections).toHaveLength(sections.length);
  });
});

describe("groupModelChoices under a shared heading", () => {
  it("sorts another provider's models while a compatible endpoint keeps its order", () => {
    const choices = [
      {
        key: "a",
        label: "x",
        provider: "custom-endpoint",
        preserveModelOrder: true,
        modelId: "model-1",
        providerLabel: "Shared",
        modelLabel: "model-1",
      },
      {
        key: "b",
        label: "x",
        provider: "custom-endpoint",
        preserveModelOrder: true,
        modelId: "model-3",
        providerLabel: "Shared",
        modelLabel: "model-3",
      },
      {
        key: "c",
        label: "x",
        provider: "zai",
        modelId: "glm-4.5",
        providerLabel: "Shared",
        modelLabel: "glm-4.5",
      },
      {
        key: "d",
        label: "x",
        provider: "zai",
        modelId: "glm-5",
        providerLabel: "Shared",
        modelLabel: "glm-5",
      },
      {
        key: "e",
        label: "x",
        provider: "custom-endpoint",
        preserveModelOrder: true,
        modelId: "model-2",
        providerLabel: "Shared",
        modelLabel: "model-2",
      },
    ];
    expect(groupModelChoices(choices, "")[0]?.data.map((choice) => choice.modelId)).toEqual([
      "glm-5",
      "glm-4.5",
      "model-1",
      "model-3",
      "model-2",
    ]);
  });
});

describe("groupModelChoices", () => {
  it("keeps same-named servers visible when they offer the same release", () => {
    const rows = connectedModelChoices(
      ["east", "west"].map((id) => ({
        id,
        provider: "openai-compatible",
        label: "Local",
        enabledModelIds: ["chat-4"],
      })),
      [],
      { byConnection: true },
    );
    const sections = collapseOlderModels(groupModelChoices(rows, ""), "", new Set());
    expect(sections.flatMap((section) => section.data.map((row) => row.credentialId))).toEqual([
      "east",
      "west",
    ]);
    expect(new Set(sections.map((section) => section.heading)).size).toBe(2);
  });

  const connected = connectedModelChoices(
    [{ provider: "openrouter", label: "OpenRouter" }],
    [
      {
        provider: "openrouter",
        providerName: "OpenRouter",
        id: "anthropic/opus",
        label: "Anthropic: Claude Opus",
      },
      {
        provider: "openrouter",
        providerName: "OpenRouter",
        id: "anthropic/sonnet",
        label: "Anthropic: Claude Sonnet",
      },
      {
        provider: "openrouter",
        providerName: "OpenRouter",
        id: "google/gemini",
        label: "Google: Gemini",
      },
    ],
  );
  const choices = chatModelChoices(connected, "retired::saved");

  it("keeps a disconnected choice first and groups catalog vendor names", () => {
    const sections = groupModelChoices(choices, "");
    expect(sections.map((section) => section.heading)).toEqual([
      undefined,
      "Anthropic (OpenRouter)",
      "Google (OpenRouter)",
    ]);
    expect(sections[0]?.data.map((choice) => choice.key)).toEqual(["retired::saved"]);
    expect(sections[1]?.data.map((choice) => choice.title)).toEqual([
      "Claude Opus",
      "Claude Sonnet",
    ]);
    expect(sections[1]?.data[0]?.label).toBe("Anthropic: Claude Opus (OpenRouter)");
  });

  it("matches the original full labels and ids and removes empty sections", () => {
    for (const query of ["OpenRouter", "Anthropic", "anthropic/opus", "Sonnet", "missing"]) {
      expect(
        groupModelChoices(choices, query).flatMap((section) =>
          section.data.map((choice) => choice.key),
        ),
      ).toEqual(filterModelChoices(choices, query).map((choice) => choice.key));
    }
    expect(groupModelChoices(choices, "Sonnet").map((section) => section.heading)).toEqual([
      "Anthropic (OpenRouter)",
    ]);
  });
});

it("offers managed models without a personal key and hides unconnected providers", () => {
  const catalog = [
    { provider: "hosted", id: "small", label: "Small", managed: true },
    { provider: "hosted", id: "large", label: "Large", managed: true },
    { provider: "other", id: "unconnected", label: "Unconnected" },
  ];
  expect(connectedModelChoices([], catalog).map((choice) => choice.key)).toEqual([
    "hosted::small",
    "hosted::large",
  ]);
  expect(connectedModelChoices([{ provider: "hosted", label: "Hosted" }], catalog)).toHaveLength(2);
});

it("locks a Space only to managed models, starting on the owner's default when it is one", () => {
  const catalog = [
    { provider: "hosted", id: "small", label: "Small", managed: true },
    { provider: "hosted", id: "large", label: "Large", managed: true },
    { provider: "own", id: "personal", label: "Personal" },
  ];
  const lock = (preferred: { provider: string; modelId: string }) =>
    spaceModelChoices(catalog, "", preferred);
  expect(lock({ provider: "hosted", modelId: "large" })).toEqual({
    choices: [
      expect.objectContaining({ key: "hosted::small" }),
      expect.objectContaining({ key: "hosted::large" }),
    ],
    first: { provider: "hosted", modelId: "large" },
  });
  // A default only the owner's own connection runs would fail every member's run.
  expect(lock({ provider: "own", modelId: "personal" }).first).toEqual({
    provider: "hosted",
    modelId: "small",
  });
});

it("shows a Space's policies to its owner once shared or limited, and saves whole policies", () => {
  const view = {
    model: null,
    membersCreateBots: true,
    allowedTools: null,
    canEdit: true,
    tools: [
      { key: "app:github", kind: "app" as const, name: "GitHub" },
      { key: "mcp:notes", kind: "mcp" as const, name: "Notes" },
    ],
  };
  const settings = (overrides: object, members: number) =>
    spacePolicySettings({ ...view, ...overrides }, members, [], undefined);
  expect(settings({}, 1)).toBeNull();
  expect(settings({ canEdit: false, membersCreateBots: false }, 2)).toBeNull();
  expect(settings({ membersCreateBots: false }, 1)?.policy).toEqual({
    model: null,
    membersCreateBots: false,
    allowedTools: null,
  });

  const shared = settings({}, 2)!;
  // Limiting starts from every tool listed, so nothing in use stops at once.
  expect(shared.limitTools(true).allowedTools).toEqual(["app:github", "mcp:notes"]);
  expect(shared.change({ membersCreateBots: false })).toEqual({
    model: null,
    membersCreateBots: false,
    allowedTools: null,
  });

  const limited = settings({ allowedTools: ["app:github"] }, 2)!;
  expect(limited.toolAllowed("app:github")).toBe(true);
  expect(limited.allowTool("mcp:notes", true).allowedTools).toEqual(["app:github", "mcp:notes"]);
  // Turning an already-allowed tool back on keeps one entry, not two.
  expect(limited.allowTool("app:github", true).allowedTools).toEqual(["app:github"]);
  expect(limited.allowTool("app:github", false).allowedTools).toEqual([]);
  expect(limited.limitTools(false).allowedTools).toBeNull();
});

describe("connectionForModelChoice", () => {
  const connections = [
    { id: "newest", provider: "zai", label: "Newest" },
    { id: "preferred", provider: "zai", label: "Preferred", preferenceRank: 0, modelId: "glm-5.3" },
    { id: "matching", provider: "zai", label: "Matching", preferenceRank: 1, modelId: "glm-flash" },
  ];

  it.each(["openai", "openai-compatible"])(
    "uses the saved preference over the displayed Space main for %s",
    (provider) => {
      const common = { provider, enabledModelIds: ["shared"], label: "Server" };
      const servers = [
        { ...common, id: "main", modelId: "shared", preferenceModelId: "other", preferenceRank: 1 },
        { ...common, id: "first", modelId: "fast", preferenceRank: 0 },
      ];
      expect(connectionForModelChoice(servers, { provider, modelId: "shared" })?.id).toBe("first");
      expect(connectionForModelChoice(servers, { provider, modelId: "other" })?.id).toBe("main");
    },
  );

  it("uses connection order for unranked servers even when an older one displays the Space main", () => {
    const provider = "openai-compatible";
    const common = { provider, enabledModelIds: ["shared"], label: "Server" };
    const servers = [
      { ...common, id: "new" },
      { ...common, id: "old", isDefault: true, modelId: "main", preferenceModelId: null },
    ];
    expect(connectionForModelChoice(servers, { provider, modelId: "shared" })?.id).toBe("new");
  });

  it("picks the connection runs would use for an unpinned row", () => {
    const pick = (modelId: string, credentialId?: string) =>
      connectionForModelChoice(connections, { provider: "zai", modelId, credentialId })?.id;
    expect(pick("glm-flash")).toBe("matching");
    expect(pick("glm-other")).toBe("preferred");
    expect(pick("glm-flash", "newest")).toBe("newest");
  });

  it("prefers provider preference over isDefault for OpenAI-compatible rows and falls back to enabled models", () => {
    const compatible = [
      {
        id: "main",
        provider: "openai-compatible",
        label: "Main",
        isDefault: true,
        preferenceRank: 1,
        modelId: "main-model",
        enabledModelIds: ["main-model", "shared-model", "main-only"],
      },
      {
        id: "preferred",
        provider: "openai-compatible",
        label: "Preferred",
        isDefault: false,
        preferenceRank: 0,
        modelId: "preferred-model",
        enabledModelIds: ["preferred-model", "shared-model"],
      },
    ];
    const pick = (modelId: string, credentialId?: string) =>
      connectionForModelChoice(compatible, {
        provider: "openai-compatible",
        modelId,
        credentialId,
      })?.id;
    expect(pick("shared-model")).toBe("preferred");
    expect(pick("main-only")).toBe("main");
    expect(pick("shared-model", "main")).toBe("main");
  });
});

it("keeps a custom server distinct from a built-in heading even after filtering", () => {
  const choices = connectedModelChoices(
    [
      {
        id: "server",
        provider: "openai-compatible",
        label: "OpenAI",
        enabledModelIds: ["private-id"],
        modelLabels: { "private-id": "Chat" },
      },
      { id: "builtin", provider: "openai", label: "Work" },
    ],
    [{ provider: "openai", providerName: "OpenAI", id: "chat", label: "Chat" }],
  );
  const groups = groupModelChoices(choices, "");
  expect(groups.map((g) => [g.heading, g.data.map((c) => c.key)])).toEqual([
    ["OpenAI (2)", ["openai-compatible::private-id"]],
    ["OpenAI", ["openai::chat"]],
  ]);
  expect(groupModelChoices(choices, "private-id")[0]?.heading).toBe("OpenAI (2)");
});

it.each([true, false])(
  "routes large compatible catalogs in one pass (byConnection=%s)",
  (byConnection) => {
    const provider = "openai-compatible";
    let reads = 0;
    const servers = Array.from({ length: 5 }, (_, index) => {
      const ids = Array.from({ length: 100 }, (_, i) => `model-${index}-${i}`);
      return {
        provider,
        id: String(index),
        label: `Server ${index}`,
        preferenceRank: 4 - index,
        get enabledModelIds() {
          reads++;
          return ids;
        },
      };
    });
    const rows = connectedModelChoices(servers, [], { byConnection });
    expect(rows).toHaveLength(500);
    expect(rows[100]).toMatchObject({ modelId: "model-1-0", providerLabel: "Server 1" });
    expect(rows.every((row) => !row.credentialId)).toBe(true);
    expect(reads).toBeLessThan(100);
  },
);

it("keeps a saved preference outside a legacy default's explicit list", () => {
  const provider = "openai-compatible";
  const servers = [
    { provider, label: "Default", isDefault: true, modelId: "main", enabledModelIds: ["main"] },
    { provider, label: "Saved", modelId: "other", preferenceModelId: "saved" },
  ];
  expect(connectionForModelChoice(servers, { provider, modelId: "saved" })).toBe(servers[1]);
});

describe("buildModelPickerView router drill-down", () => {
  it("tags OpenRouter and Concentrate AI choices as routers in connectedModelChoices", () => {
    const choices = connectedModelChoices(
      [
        { id: "c-ant", provider: "anthropic", label: "Anthropic", modelId: "claude-sonnet-4.5" },
        { id: "c-or", provider: "openrouter", label: "OpenRouter" },
        {
          id: "c-conc",
          provider: "openai-compatible",
          label: "Concentrate AI",
          baseUrl: "https://api.concentrate.ai/v1",
          enabledModelIds: ["anthropic/claude-opus-4.5", "openai/gpt-5"],
        },
        {
          id: "c-local",
          provider: "openai-compatible",
          label: "Local Ollama",
          baseUrl: "http://localhost:11434/v1",
          enabledModelIds: ["llama3.2"],
        },
      ],
      [
        {
          provider: "anthropic",
          providerName: "Anthropic",
          id: "claude-sonnet-4.5",
          label: "Claude Sonnet 4.5",
        },
        {
          provider: "openrouter",
          providerName: "OpenRouter",
          id: "anthropic/claude-opus-5.5",
          label: "Anthropic: Claude Opus 5.5",
        },
        {
          provider: "openai-compatible",
          providerName: "OpenAI-compatible",
          id: "custom",
          label: "Custom",
          placeholder: true,
          endpointPresets: [
            {
              id: "concentrate",
              name: "Concentrate AI",
              baseUrl: "https://api.concentrate.ai/v1",
              modelRouter: true,
            },
          ],
        },
      ],
    );
    expect(isRouterChoice(choices.find((c) => c.provider === "anthropic")!)).toBe(false);
    expect(isRouterChoice(choices.find((c) => c.provider === "openrouter")!)).toBe(true);
    expect(isRouterChoice(choices.find((c) => c.providerLabel === "Concentrate AI")!)).toBe(true);
    expect(isRouterChoice(choices.find((c) => c.providerLabel === "Local Ollama")!)).toBe(false);
  });

  it("lists the server's included models directly, but not a person's own router connection", () => {
    const included = {
      provider: "openrouter",
      providerName: "OpenRouter",
      id: "anthropic/claude-opus-5.5",
      label: "Anthropic: Claude Opus 5.5",
      managed: true,
      creditOfferingId: "offering-opus",
    };
    const view = (
      credentials: Parameters<typeof connectedModelChoices>[0],
      entry: Parameters<typeof connectedModelChoices>[1][number] = included,
    ) =>
      buildModelPickerView(connectedModelChoices(credentials, [entry]), {
        selectedKey: "",
        path: {},
        searching: false,
        expanded: new Set(),
      });

    const withCredits = view([]);
    expect(withCredits.sections.flatMap((s) => s.data.map((c) => c.modelId))).toEqual([
      included.id,
    ]);
    expect(withCredits.drillRows).toEqual([]);

    // A server without included models offers the router's whole catalog the same way.
    const wholeCatalog = view([], { ...included, creditOfferingId: undefined });
    expect(wholeCatalog.drillRows.map((row) => row.label)).toEqual(["OpenRouter"]);

    const withOwnKey = view([{ id: "c-or", provider: "openrouter", label: "OpenRouter" }]);
    expect(withOwnKey.sections.flatMap((s) => s.data)).toEqual([]);
    expect(withOwnKey.drillRows.map((row) => row.label)).toEqual(["OpenRouter"]);
  });

  it("drills root -> router -> vendor -> models, skips vendor when <= 1 vendor, and flattens search", () => {
    const choices = [
      {
        key: "anthropic::claude-sonnet-4.5",
        label: "Claude Sonnet 4.5 (Anthropic)",
        provider: "anthropic",
        providerLabel: "Anthropic",
        modelLabel: "Claude Sonnet 4.5",
        modelId: "claude-sonnet-4.5",
      },
      {
        key: "openrouter::anthropic/claude-opus-5.5",
        label: "Anthropic: Claude Opus 5.5 (OpenRouter)",
        provider: "openrouter",
        providerLabel: "OpenRouter",
        modelLabel: "Anthropic: Claude Opus 5.5",
        modelId: "anthropic/claude-opus-5.5",
      },
      {
        key: "openrouter::deepseek/deepseek-v4.1-flash",
        label: "DeepSeek: DeepSeek V4.1 Flash (OpenRouter)",
        provider: "openrouter",
        providerLabel: "OpenRouter",
        modelLabel: "DeepSeek: DeepSeek V4.1 Flash",
        modelId: "deepseek/deepseek-v4.1-flash",
      },
      {
        key: "openai-compatible::bare-model",
        label: "bare-model (Concentrate AI)",
        provider: "openai-compatible",
        providerLabel: "Concentrate AI",
        modelLabel: "bare-model",
        modelId: "bare-model",
        modelRouter: true,
      },
    ];

    const root = buildModelPickerView(choices, {
      selectedKey: "openrouter::anthropic/claude-opus-5.5",
      path: {},
      searching: false,
      expanded: new Set(),
    });
    expect(root.sections.map((s) => s.heading)).toEqual(["Anthropic"]);
    expect(root.drillRows.map((d) => [d.label, d.selectedLabel])).toEqual([
      ["OpenRouter", "Claude Opus 5.5"],
      ["Concentrate AI", undefined],
    ]);

    const openRouter = buildModelPickerView(choices, {
      selectedKey: "openrouter::anthropic/claude-opus-5.5",
      path: root.drillRows[0]!.nextPath,
      searching: false,
      expanded: new Set(),
    });
    expect(openRouter.title).toBe("OpenRouter");
    expect(openRouter.parentPath).toEqual({});
    expect(openRouter.drillRows.map((d) => [d.label, d.selectedLabel])).toEqual([
      ["Anthropic", "Claude Opus 5.5"],
      ["DeepSeek", undefined],
    ]);

    const anthropic = buildModelPickerView(choices, {
      selectedKey: "openrouter::anthropic/claude-opus-5.5",
      path: openRouter.drillRows[0]!.nextPath,
      searching: false,
      expanded: new Set(),
    });
    expect(anthropic.title).toBe("Anthropic");
    expect(anthropic.parentPath).toEqual(root.drillRows[0]!.nextPath);
    expect(anthropic.sections[0]?.data.map((c) => c.title)).toEqual(["Claude Opus 5.5"]);

    // Concentrate with 0/1 vendor skips directly to models.
    const concentrate = buildModelPickerView(choices, {
      selectedKey: "",
      path: root.drillRows[1]!.nextPath,
      searching: false,
      expanded: new Set(),
    });
    expect(concentrate.drillRows).toEqual([]);
    expect(concentrate.sections[0]?.data.map((c) => c.title)).toEqual(["bare-model"]);

    // Searching at root flattens all matches.
    const searchRoot = buildModelPickerView(choices, {
      selectedKey: "",
      path: {},
      searching: true,
      expanded: new Set(),
    });
    expect(searchRoot.drillRows).toEqual([]);
    expect(searchRoot.sections.flatMap((s) => s.data.map((c) => c.key))).toHaveLength(4);
  });
});
