import { describe, expect, it } from "vitest";
import { expectLinearTime } from "../testing/timing.test-support.js";
import {
  connectedBackupOptions,
  connectionDisplayName,
  distinctModelLabels,
  modelMenuLabels,
  modelRoleChoiceKey,
  moveBackupChoice,
  providerDisplayName,
  roleConnectionNames,
  roleModelLabel,
  sameBackupChoices,
  withConnectionName,
} from "./model-backups.js";
import type { ModelBackupChoice, ModelCatalogEntry, ModelCredential } from "./model-connections.js";
import { organizationModelProviders } from "./model-connections.js";
import { ModelRoleSettingsSchema } from "./model-roles.js";

it("reserves the translated manual option even for raw IDs", () => {
  expect(modelMenuLabels(["其他模型…", "其他模型… (2)"], undefined, "其他模型…")).toEqual({
    "其他模型…": "其他模型… (3)",
  });
});

it("reserves real model names before qualifying duplicates", () => {
  const labels = distinctModelLabels(["a", "b", "c", "Chat (a) (2)"], {
    a: "Chat",
    b: "Chat",
    c: "Chat (a)",
  });
  expect(labels).toEqual({ a: "Chat (a) (3)", b: "Chat (b)", c: "Chat (a)" });
});

it("distinguishes models whose names look identical when spaces collapse", () => {
  const labels = distinctModelLabels(["a", "b", "Local Chat (a)"], {
    a: "Local  Chat",
    b: "Local Chat",
  });
  expect(labels).toEqual({ a: "Local  Chat (a) (2)", b: "Local Chat (b)" });
});

const catalog: ModelCatalogEntry[] = [
  {
    provider: "anthropic",
    providerName: "Anthropic",
    id: "claude-sonnet",
    label: "Claude Sonnet",
    billing: "",
  },
  {
    provider: "anthropic",
    providerName: "Anthropic",
    id: "claude-haiku",
    label: "Claude Haiku",
    billing: "",
  },
  {
    provider: "unconnected",
    providerName: "Unconnected",
    id: "model-1",
    label: "Model 1",
    billing: "",
  },
  {
    provider: "anthropic",
    id: "anthropic-placeholder",
    label: "Anthropic",
    billing: "",
    placeholder: true,
  },
  {
    provider: "openai-compatible",
    providerName: "OpenAI-compatible",
    id: "custom-from-catalog",
    label: "Custom from catalog",
    billing: "",
  },
];
const credentials: ModelCredential[] = [
  {
    id: "cred-anthropic",
    provider: "anthropic",
    label: "Anthropic",
    hasKey: true,
    isDefault: true,
  },
  {
    id: "cred-openai-compatible",
    provider: "openai-compatible",
    label: "Local server",
    hasKey: true,
    isDefault: false,
    modelId: "custom-model",
  },
];
const choices: ModelBackupChoice[] = [
  { provider: "anthropic", modelId: "claude-sonnet" },
  { provider: "anthropic", modelId: "claude-haiku" },
];

describe("connected backup model choices", () => {
  it("omits the display-only Space model from role choices", () => {
    const server = {
      ...credentials[1]!,
      enabledModelIds: ["custom-model", "active"],
      displayOnlyModelId: "custom-model",
    };
    expect(connectedBackupOptions(catalog, [server]).map((row) => row.modelId)).toEqual(["active"]);
  });

  it("uses the compatible server label for a role without changing the model id", () => {
    const server = { ...credentials[1]!, modelLabels: { "custom-model": "Local Chat" } };
    expect(connectedBackupOptions(catalog, [server])).toMatchObject([
      { modelId: "custom-model", label: "Local Chat" },
    ]);
  });

  it("keeps deployment labels independent of a personal connection for the same model", () => {
    const server = { ...credentials[1]!, modelLabels: { "custom-model": "Personal chat" } };
    const choice = { provider: server.provider, modelId: "custom-model" };
    expect(roleModelLabel(choice, undefined, server, true)).toBe("custom-model");
    expect(roleModelLabel(choice, undefined, server, false)).toBe("Personal chat");
  });

  it("distinguishes identical compatible server names in role menus", () => {
    const server = { ...credentials[1]!, modelLabels: { "custom-model": "Local Chat" } };
    const newer = { ...server, id: "second", visionModelIds: ["custom-model"] };
    const rows = connectedBackupOptions(catalog, [newer, server]);
    expect(rows.map((row) => row.connectionName)).toEqual([
      "OpenAI-compatible (Local server) (2)",
      "OpenAI-compatible (Local server)",
    ]);
    expect(connectedBackupOptions(catalog, [newer, server], true)).toEqual([rows[0]]);
    expect(connectedBackupOptions(catalog, [server])).toEqual([rows[1]]);
    expect(connectedBackupOptions(catalog, [server, newer])).toEqual([rows[1], rows[0]]);
    const defaults = (providerName = "Provider") => ({
      providerName,
      connectionName: providerName,
    });
    const choice = { provider: server.provider, modelId: "custom-model" };
    const name = (extra: { credentialId?: string; creditOfferingId?: string }) =>
      roleConnectionNames({ ...choice, ...extra }, rows, "Included", defaults).connectionName;
    expect(name({ credentialId: "second" })).toBe("OpenAI-compatible (Local server) (2)");
    expect(name({})).toBe("OpenAI-compatible");
    expect(name({ credentialId: "removed" })).toBe("Provider");
    expect(name({ creditOfferingId: "credit" })).toBe("Included");
  });

  it("treats the catalog's provider name as a default label", () => {
    const credential = { provider: "anthropic", label: "Anthropic", baseUrl: undefined };
    expect(connectionDisplayName(credential, "Claude subscription", ["Anthropic"])).toBe(
      "Claude subscription",
    );
    expect(connectionDisplayName({ ...credential, label: "Work" }, "Claude subscription")).toBe(
      "Claude subscription (Work)",
    );
  });
  it("names a provider by its subscription only when it is signed in with", () => {
    const entry = {
      provider: "anthropic",
      providerName: "Anthropic",
      subscriptionName: "Claude subscription",
    };
    expect(providerDisplayName({ ...entry, auth: "both" })).toBe("Anthropic");
    expect(providerDisplayName({ ...entry, auth: "both" }, "api_key")).toBe("Anthropic");
    expect(providerDisplayName({ ...entry, auth: "both" }, "sign-in")).toBe("Claude subscription");
    expect(providerDisplayName({ ...entry, auth: "oauth" })).toBe("Claude subscription");
    expect(providerDisplayName({ provider: "openai", providerName: "OpenAI" }, "oauth")).toBe(
      "OpenAI",
    );
    expect(providerDisplayName({ provider: "custom" })).toBe("custom");
  });
  it("names a signed-in connection by its subscription in every option", () => {
    const claude: ModelCatalogEntry = {
      provider: "anthropic",
      providerName: "Anthropic",
      subscriptionName: "Claude subscription",
      auth: "both",
      id: "claude-sonnet",
      label: "Claude Sonnet",
      billing: "",
    };
    const subscription = {
      id: "cred-claude",
      provider: "anthropic",
      label: "Anthropic",
      hasKey: true,
      isDefault: true,
      authKind: "oauth" as const,
    };
    const [signedIn] = connectedBackupOptions([claude], [subscription]);
    expect(signedIn).toMatchObject({
      providerName: "Claude subscription",
      connectionName: "Claude subscription",
    });
    const [withKey] = connectedBackupOptions([claude], [{ ...subscription, authKind: "api_key" }]);
    expect(withKey).toMatchObject({ providerName: "Anthropic", connectionName: "Anthropic" });
  });
  it("offers computer use only seeing models on the member's own connections", () => {
    const managed: ModelCatalogEntry = {
      provider: "openrouter",
      providerName: "OpenRouter",
      id: "hosted-vision",
      label: "Hosted vision",
      billing: "",
      managed: true,
    };
    const local = {
      ...credentials[1]!,
      enabledModelIds: ["custom-model", "custom-vision"],
      visionModelIds: ["custom-vision"],
    };
    const offered = (computerUse: boolean) =>
      connectedBackupOptions([...catalog, managed], [credentials[0]!, local], computerUse).map(
        (option) => option.modelId,
      );
    expect(offered(false)).toEqual(expect.arrayContaining(["hosted-vision", "custom-model"]));
    expect(offered(true)).toContain("custom-vision");
    expect(offered(true)).not.toContain("custom-model");
    expect(offered(true)).not.toContain("hosted-vision");
  });
  it.each([undefined, []])(
    "keeps models with undeclared image support out of computer use (%j)",
    (visionModelIds) => {
      const local = {
        ...credentials[1]!,
        enabledModelIds: ["custom-model"],
        visionModelIds,
      };
      expect(
        connectedBackupOptions(catalog, [local], false).map((option) => option.modelId),
      ).toContain("custom-model");
      expect(connectedBackupOptions(catalog, [local], true)).toEqual([]);
    },
  );
  it("offers only non-placeholder catalog models for connected providers", () => {
    expect(connectedBackupOptions(catalog, credentials)).toEqual([
      {
        provider: "anthropic",
        modelId: "claude-sonnet",
        label: "Claude Sonnet",
        providerName: "Anthropic",
        credentialId: "cred-anthropic",
        connectionName: "Anthropic",
      },
      {
        provider: "anthropic",
        modelId: "claude-haiku",
        label: "Claude Haiku",
        providerName: "Anthropic",
        credentialId: "cred-anthropic",
        connectionName: "Anthropic",
      },
      {
        provider: "openai-compatible",
        modelId: "custom-model",
        label: "custom-model",
        providerName: "OpenAI-compatible",
        credentialId: "cred-openai-compatible",
        connectionName: "OpenAI-compatible (Local server)",
      },
    ]);
  });

  it("keeps an unnamed compatible model and skips disconnected catalog rows", () => {
    const mobileCatalog: ModelCatalogEntry[] = [
      {
        provider: "anthropic",
        providerName: "Anthropic",
        id: "sonnet",
        label: "Sonnet",
        billing: "",
      },
      {
        provider: "anthropic",
        providerName: "Anthropic",
        id: "haiku",
        label: "Haiku",
        billing: "",
      },
      { provider: "other", id: "other-model", label: "Other", billing: "" },
      {
        provider: "anthropic",
        id: "placeholder",
        label: "Anthropic",
        billing: "",
        placeholder: true,
      },
      { provider: "openai-compatible", id: "server-model", label: "Server model", billing: "" },
    ];
    const mobileCredentials: ModelCredential[] = [
      {
        id: "anthropic-credential",
        provider: "anthropic",
        label: "Anthropic",
        hasKey: true,
        isDefault: false,
      },
      {
        id: "compatible-credential",
        provider: "openai-compatible",
        label: "Private endpoint",
        hasKey: true,
        isDefault: false,
        modelId: "custom-model",
      },
    ];

    expect(
      connectedBackupOptions(mobileCatalog, mobileCredentials).map(
        ({ provider, modelId, credentialId }) => ({ provider, modelId, credentialId }),
      ),
    ).toEqual([
      { provider: "anthropic", modelId: "sonnet", credentialId: "anthropic-credential" },
      { provider: "anthropic", modelId: "haiku", credentialId: "anthropic-credential" },
      {
        provider: "openai-compatible",
        modelId: "custom-model",
        credentialId: "compatible-credential",
      },
    ]);
  });

  it("offers one compatible option per enabled model id", () => {
    const enabled = credentials.map((credential) =>
      credential.provider === "openai-compatible"
        ? { ...credential, enabledModelIds: ["custom-model", "custom-from-catalog"] }
        : credential,
    );
    expect(
      connectedBackupOptions(catalog, enabled).filter(
        (option) => option.provider === "openai-compatible",
      ),
    ).toMatchObject([
      {
        provider: "openai-compatible",
        modelId: "custom-model",
        label: "custom-model",
        providerName: "OpenAI-compatible",
      },
      {
        provider: "openai-compatible",
        modelId: "custom-from-catalog",
        label: "Custom from catalog",
        providerName: "OpenAI-compatible",
      },
    ]);
  });

  it("offers each compatible connection's own enabled ids", () => {
    const connection = credentials[1]!;
    expect(
      connectedBackupOptions(
        [],
        [
          { ...connection, modelId: undefined, enabledModelIds: ["a", "b"] },
          { ...connection, id: "second", modelId: undefined, enabledModelIds: ["b", "c"] },
          { ...connection, id: "empty", modelId: undefined },
        ],
      ).map((option) => [option.credentialId, option.modelId]),
    ).toEqual([
      ["cred-openai-compatible", "a"],
      ["cred-openai-compatible", "b"],
      ["second", "b"],
      ["second", "c"],
    ]);
  });

  it("offers a provider's models once per connection, named by the connection", () => {
    const work: ModelCredential = {
      ...credentials[0]!,
      id: "cred-anthropic-work",
      label: "Work",
      isDefault: false,
    };
    const options = connectedBackupOptions(catalog, [credentials[0]!, work]).filter(
      (option) => option.provider === "anthropic",
    );
    expect(options.map((option) => [option.connectionName, option.modelId])).toEqual([
      ["Anthropic", "claude-sonnet"],
      ["Anthropic", "claude-haiku"],
      ["Anthropic (Work)", "claude-sonnet"],
      ["Anthropic (Work)", "claude-haiku"],
    ]);
    expect(new Set(options.map(modelRoleChoiceKey)).size).toBe(4);
  });

  it("offers a model only under the connections that can run it", () => {
    const work: ModelCredential = { ...credentials[0]!, id: "cred-anthropic-work", label: "Work" };
    const limited = catalog.map((entry) =>
      entry.id === "claude-haiku" ? { ...entry, credentialIds: [work.id] } : entry,
    );
    expect(
      connectedBackupOptions(limited, [credentials[0]!, work])
        .filter((option) => option.provider === "anthropic")
        .map((option) => [option.credentialId, option.modelId]),
    ).toEqual([
      ["cred-anthropic", "claude-sonnet"],
      ["cred-anthropic-work", "claude-sonnet"],
      ["cred-anthropic-work", "claude-haiku"],
    ]);
  });

  it("offers deployment-managed models only while the provider has no connection", () => {
    const managed: ModelCatalogEntry = { ...catalog[2]!, managed: true };
    expect(connectedBackupOptions([managed], [])).toEqual([
      {
        provider: "unconnected",
        modelId: "model-1",
        label: "Model 1",
        providerName: "Unconnected",
        connectionName: "Unconnected",
      },
    ]);
  });

  it("names a connection by its label, adding the provider when the label omits it", () => {
    const base = { provider: "openai-codex", label: "ChatGPT" };
    expect(connectionDisplayName(base, "ChatGPT")).toBe("ChatGPT");
    expect(connectionDisplayName({ ...base, label: "ChatGPT 2" }, "ChatGPT")).toBe("ChatGPT 2");
    expect(connectionDisplayName({ ...base, label: "me@example.com" }, "ChatGPT")).toBe(
      "ChatGPT (me@example.com)",
    );
    expect(connectionDisplayName({ ...base, label: "openai-codex" }, "ChatGPT")).toBe("ChatGPT");
  });

  it.each([
    "Hosted service",
    "Hosted service Work",
    "hosted SERVICE Work",
    "  Hosted service Work  ",
  ])("does not repeat the endpoint name in %s", (label) => {
    expect(
      connectionDisplayName(
        { provider: "openai-compatible", endpointName: "Hosted service", label },
        "OpenAI-compatible",
      ),
    ).toBe(label.trim());
  });

  it("adds the endpoint name to a label that omits it", () => {
    expect(
      connectionDisplayName(
        { provider: "openai-compatible", endpointName: "Hosted service", label: "Work" },
        "OpenAI-compatible",
      ),
    ).toBe("Hosted service (Work)");
  });

  it("keeps compatible provider prefixes when there is no endpoint name", () => {
    expect(
      connectionDisplayName(
        { provider: "openai-compatible", label: "OpenAI-compatible Work" },
        "OpenAI-compatible",
      ),
    ).toBe("OpenAI-compatible Work");
  });

  it("does not duplicate the endpoint name or OpenAI-compatible label in compatible backup options", () => {
    expect(
      connectedBackupOptions(catalog, [
        { ...credentials[1]!, endpointName: "Hosted service", label: "Hosted service Work" },
        {
          ...credentials[1]!,
          id: "cred-preset",
          endpointName: "Concentrate AI",
          label: "OpenAI-compatible",
        },
      ]).map((option) => option.connectionName),
    ).toEqual(["Hosted service Work", "Concentrate AI"]);
  });

  it("omits a sole OAuth subscription's email in lists, and keeps it when multiple exist", () => {
    const entry = {
      provider: "openai-codex",
      id: "gpt-5",
      label: "GPT-5",
      providerName: "OpenAI",
      subscriptionName: "ChatGPT subscription",
      billing: "",
    };
    const first = {
      ...credentials[0]!,
      id: "sub-1",
      provider: "openai-codex",
      authKind: "oauth" as const,
      label: "one@example.com",
    };
    const second = { ...first, id: "sub-2", label: "two@example.com" };
    expect(connectedBackupOptions([entry], [first]).map((o) => o.connectionName)).toEqual([
      "ChatGPT subscription",
    ]);
    expect(connectedBackupOptions([entry], [first, second]).map((o) => o.connectionName)).toEqual([
      "ChatGPT subscription (one@example.com)",
      "ChatGPT subscription (two@example.com)",
    ]);
  });

  it("moves a backup one place without changing the source list", () => {
    expect(moveBackupChoice(choices, 1, -1)).toEqual([choices[1], choices[0]]);
    expect(choices).toEqual([
      { provider: "anthropic", modelId: "claude-sonnet" },
      { provider: "anthropic", modelId: "claude-haiku" },
    ]);
    expect(moveBackupChoice(choices, 0, -1)).toEqual(choices);
    expect(moveBackupChoice(choices, 1, 1)).toEqual(choices);
  });

  it("compares ordered pairs exactly", () => {
    expect(sameBackupChoices(choices, [...choices])).toBe(true);
    expect(sameBackupChoices(choices, [choices[1]!, choices[0]!])).toBe(false);
    expect(sameBackupChoices(choices, [{ ...choices[0]!, modelId: "other" }, choices[1]!])).toBe(
      false,
    );
  });
});

it("keeps saved Azure connections available for backup selection", () => {
  const legacy = { provider: "azure-openai-responses", modelId: "gpt-4o" };
  const current = { provider: "azure", modelId: "gpt-4o" };
  expect(
    connectedBackupOptions(
      [{ provider: "azure", id: "gpt-4o", label: "GPT-4o", billing: "" }],
      [
        {
          id: "credential-azure",
          provider: legacy.provider,
          label: "Azure",
          hasKey: true,
          isDefault: true,
        },
      ],
    ),
  ).toMatchObject([current]);
  expect(sameBackupChoices([legacy], [current])).toBe(true);
});

describe("withConnectionName", () => {
  it("names the connection after the model without nesting brackets", () => {
    expect(withConnectionName("Claude Sonnet", "OpenRouter")).toBe("Claude Sonnet (OpenRouter)");
    expect(withConnectionName("Claude Sonnet", "OpenRouter (Work)")).toBe(
      "Claude Sonnet (OpenRouter, Work)",
    );
    expect(withConnectionName("M", "A (B) (C)")).toBe("M (A (B), C)");
    expect(withConnectionName("M", "A ()")).toBe("M (A ())");
    expect(withConnectionName("M", " (B)")).toBe("M ( (B))");
  });

  it("stays fast on a long name full of brackets", () => {
    expectLinearTime(() => withConnectionName("M", `a (${"a (".repeat(100_000)}`));
  });
});

it("offers credit and personal funding for the same model as separate connection rows", () => {
  const entry = {
    provider: "provider-example",
    id: "model-example",
    label: "Example",
    billing: "",
    creditOfferingId: "offering-example",
  };
  const options = connectedBackupOptions(
    [entry],
    [
      {
        id: "personal-example",
        provider: entry.provider,
        label: "Personal",
        hasKey: true,
        isDefault: true,
      },
    ],
  );
  expect(options).toHaveLength(2);
  expect(options).toContainEqual(
    expect.objectContaining({
      creditOfferingId: "offering-example",
      connectionName: "Rakazo credits",
    }),
  );
  expect(options).toContainEqual(expect.objectContaining({ credentialId: "personal-example" }));
  expect(new Set(options.map(modelRoleChoiceKey)).size).toBe(2);
});

it("accepts distinct unpinned and credit-funded backups but rejects duplicate funding", () => {
  const choice = { provider: "provider-example", modelId: "model-example" };
  const credit = { ...choice, creditOfferingId: "offering-example" };
  expect(
    ModelRoleSettingsSchema.safeParse({ primary: null, backups: [choice, credit] }).success,
  ).toBe(true);
  expect(
    ModelRoleSettingsSchema.safeParse({ primary: null, backups: [credit, credit] }).success,
  ).toBe(false);
});

it("hides saved CLI connections when the catalog stops offering them and excludes CLI from org providers", () => {
  const cliCred = {
    id: "cred-cli",
    provider: "antigravity-cli",
    label: "Gemini (Antigravity CLI)",
    hasKey: true,
    isDefault: false,
    authKind: "cli" as const,
    enabledModelIds: ["gemini-3-pro"],
  };
  expect(connectedBackupOptions([], [cliCred], false, true)).toEqual([]);
  const signedIn = {
    provider: cliCred.provider,
    id: cliCred.provider,
    label: cliCred.label,
    billing: "subscription",
    auth: "oauth" as const,
    cliRuntime: true,
    placeholder: true,
  };
  expect(connectedBackupOptions([signedIn], [cliCred], false, true)).toContainEqual(
    expect.objectContaining({ credentialId: cliCred.id, modelId: "gemini-3-pro" }),
  );
  expect(
    organizationModelProviders([
      { id: "anthropic", auth: "both" },
      { id: "antigravity-cli", auth: "cli" },
      { id: "custom", baseUrl: "https://example.test/v1" },
    ]),
  ).toEqual([{ id: "anthropic", auth: "both" }]);
});

it("allocates suffixes once for many IDs with the same visible title", () => {
  const ids = Array.from(
    { length: 12000 },
    (_, i) => `a${i.toString(2).replaceAll("0", " ").replaceAll("1", "\t")}b`,
  );
  const labels = Object.fromEntries(ids.map((id) => [id, "Chat"]));
  expectLinearTime(() => {
    const names = distinctModelLabels(ids, labels);
    expect(names[ids.at(-1)!]).toBe(`Chat (${ids.at(-1)}) (12000)`);
  });
});
