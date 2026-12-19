import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import type * as Adapters from "@rakazo/adapters";
import type { CodexLiveCatalog } from "@rakazo/adapters";
import { verifyModelServesAgents } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { ModelConnectInputSchema, OPENAI_COMPATIBLE_PROVIDER_ID } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { modelConnectErrorKind } from "./model-connect-analytics.js";
import { createModelConnector, prepareModelCredential } from "./model-credentials.js";

const compatibleKeyCheck = vi.hoisted(() => vi.fn());
vi.mock("@rakazo/adapters", async (importOriginal) => {
  const adapters = await importOriginal<typeof Adapters>();
  compatibleKeyCheck.mockImplementation(adapters.verifyOpenAiCompatibleApiKey);
  return { ...adapters, verifyOpenAiCompatibleApiKey: compatibleKeyCheck };
});

describe("project routing connection checks", () => {
  it.each([
    {
      name: "unchanged routing",
      routing: { projectId: "example-project", region: "global" },
      input: { projectId: "example-project", region: "global", maxTokens: 4096 },
      checked: false,
    },
    {
      name: "changed region",
      routing: { projectId: "example-project", region: "global" },
      input: { region: "us-central1" },
      checked: true,
    },
    {
      name: "added project",
      routing: {},
      input: { projectId: "example-project", region: "global" },
      checked: true,
    },
    { name: "new key", routing: {}, input: { apiKey: "replacement-fixture-key" }, checked: true },
    {
      name: "corrupt saved material",
      routing: {},
      input: { apiKey: "replacement-fixture-key" },
      checked: true,
      stored: '{"kind":"api_key","key":17}',
    },
    {
      name: "empty saved key",
      routing: {},
      input: { apiKey: "replacement-fixture-key" },
      checked: true,
      stored: '{"kind":"api_key","key":""}',
    },
    { name: "legacy limits", routing: {}, input: { maxTokens: 4096 }, checked: false },
  ])("checks only connection changes: $name", async (scenario) => {
    const { routing, input, checked } = scenario;
    const check = vi.fn(async () => undefined);
    const saved = {
      id: "credential-fixture",
      userId: "user-fixture",
      provider: "google-vertex",
      secretId: "secret-fixture",
    };
    const deps = {
      env: {},
      prisma: {
        space: { findUniqueOrThrow: async () => ({ organization: { allowPersonalModels: true } }) },
        userModelCredential: { findFirst: vi.fn(async () => saved) },
        secret: { findFirst: vi.fn(async () => ({ ciphertext: "fixture-ciphertext" })) },
      },
      secrets: {
        load: vi.fn(async () =>
          "stored" in scenario
            ? scenario.stored
            : JSON.stringify({ kind: "api_key", key: "fixture-model-key", ...routing }),
        ),
      },
      modelConnectionCheck: check,
    } as unknown as RouterDeps;
    const connector = createModelConnector(deps, {} as CodexLiveCatalog);
    await connector.verifyModelConnection(
      { userId: "user-fixture", spaceId: "space-fixture" } as Actor,
      ModelConnectInputSchema.parse({
        provider: saved.provider,
        credentialId: saved.id,
        modelId: "gemini-4-hydrogen",
        ...input,
      }),
      undefined,
    );
    expect(check).toHaveBeenCalledTimes(checked ? 1 : 0);
    if (checked)
      expect(check).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: saved.provider,
          id: "gemini-4-hydrogen",
          ...routing,
          ...input,
        }),
        expect.any(Object),
      );
  });
});

describe("failed connection messages", () => {
  function connector(check: () => Promise<void>) {
    const saved = {
      id: "credential-fixture",
      userId: "user-fixture",
      provider: "google-vertex",
      secretId: "secret-fixture",
    };
    const deps = {
      env: {},
      prisma: {
        space: { findUniqueOrThrow: async () => ({ organization: { allowPersonalModels: true } }) },
        userModelCredential: { findFirst: vi.fn(async () => saved) },
        secret: { findFirst: vi.fn(async () => ({ ciphertext: "fixture-ciphertext" })) },
      },
      secrets: {
        load: vi.fn(async () =>
          JSON.stringify({
            kind: "api_key",
            key: "fixture-saved-key",
            projectId: "example-project",
            region: "global",
          }),
        ),
      },
      modelConnectionCheck: check,
    } as unknown as RouterDeps;
    const { verifyModelConnection } = createModelConnector(deps, {} as CodexLiveCatalog);
    return (input: Record<string, unknown>) =>
      verifyModelConnection(
        { userId: "user-fixture", spaceId: "space-fixture" } as Actor,
        ModelConnectInputSchema.parse({
          provider: saved.provider,
          credentialId: saved.id,
          modelId: "gemini-4-hydrogen",
          ...input,
        }),
        undefined,
      );
  }

  it.each([
    [401, "auth"],
    [403, "access"],
    [404, "model"],
  ] as const)(
    "preserves the classification of a %i probe after sanitizing its message",
    async (status, kind) => {
      const apiKey = "replacement-fixture-key";
      const verify = connector(() =>
        verifyModelServesAgents(
          { provider: "groq", id: "openai/gpt-oss-120b", apiKey },
          { fetch: async () => Response.json({ error: { message: "Refused" } }, { status }) },
        ),
      );
      const failure = await verify({ apiKey }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(ClientError);
      expect(failure).toMatchObject({ kind: "BAD_REQUEST" });
      expect(modelConnectErrorKind(failure)).toBe(kind);
    },
  );

  it("hides the key the request carries", async () => {
    const verify = connector(async () => {
      throw new Error("The provider did not accept replacement-fixture-key for this project.");
    });
    await expect(verify({ apiKey: "replacement-fixture-key" })).rejects.toThrow(
      "The provider did not accept ••• for this project.",
    );
  });

  it("hides a saved key the request reuses, which the client never held", async () => {
    const verify = connector(async () => {
      throw new Error("The provider did not accept fixture-saved-key for this project.");
    });
    await expect(verify({ region: "us-central1" })).rejects.toThrow(
      "The provider did not accept ••• for this project.",
    );
  });

  it("hides a saved server's key and headers when a reconnect reuses them", async () => {
    const baseUrl = "https://models.example.com/v1";
    const saved = {
      id: "credential-fixture",
      userId: "user-fixture",
      provider: OPENAI_COMPATIBLE_PROVIDER_ID,
      secretId: "secret-fixture",
    };
    const deps = {
      env: {},
      prisma: {
        space: { findUniqueOrThrow: async () => ({ organization: { allowPersonalModels: true } }) },
        userModelCredential: { findFirst: vi.fn(async () => saved) },
        secret: { findFirst: vi.fn(async () => ({ ciphertext: "fixture-ciphertext" })) },
      },
      secrets: {
        load: vi.fn(async () =>
          JSON.stringify({
            kind: "openai_compatible",
            baseUrl,
            apiKey: "fixture-saved-key",
            headers: { "x-session": "fixture-saved-header" },
          }),
        ),
      },
    } as unknown as RouterDeps;
    compatibleKeyCheck.mockRejectedValueOnce(
      new Error("The server refused fixture-saved-key sent with fixture-saved-header."),
    );
    const { verifyModelConnection } = createModelConnector(deps, {} as CodexLiveCatalog);
    await expect(
      verifyModelConnection(
        { userId: "user-fixture", spaceId: "space-fixture" } as Actor,
        ModelConnectInputSchema.parse({
          provider: saved.provider,
          credentialId: saved.id,
          modelId: "example-model",
          baseUrl,
        }),
        undefined,
      ),
    ).rejects.toThrow("The server refused ••• sent with •••.");
    expect(compatibleKeyCheck).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: "fixture-saved-key",
        headers: { "x-session": "fixture-saved-header" },
      }),
      undefined,
      undefined,
    );
  });

  it("hides a credential it was not given, by its shape", async () => {
    const verify = connector(async () => {
      throw new Error("Incorrect API key provided: other-fixture-1234. Check the key.");
    });
    await expect(verify({ apiKey: "replacement-fixture-key" })).rejects.toThrow(
      "Incorrect API key provided: •••. Check the key.",
    );
  });
});

describe("model provider allowlist", () => {
  const savedAllowlist = process.env.RAKAZO_MODEL_PROVIDER_ALLOWLIST;

  afterEach(() => {
    if (savedAllowlist === undefined) delete process.env.RAKAZO_MODEL_PROVIDER_ALLOWLIST;
    else process.env.RAKAZO_MODEL_PROVIDER_ALLOWLIST = savedAllowlist;
  });

  it("refuses a key for a provider the deployment allowlist leaves out", async () => {
    process.env.RAKAZO_MODEL_PROVIDER_ALLOWLIST = "openrouter";
    await expect(
      prepareModelCredential(
        {} as unknown as RouterDeps,
        { userId: "fixture-user", spaceId: "fixture-space" } as Actor,
        {
          provider: "anthropic",
          credentialId: null,
          plaintext: "fixture-key",
          signal: undefined,
        },
        {} as unknown as CodexLiveCatalog,
      ),
    ).rejects.toThrow("This model provider is not allowed on this server.");
  });
});

it.each(["unreadable", "missing", "wrong kind", "empty catalog", "outage"])(
  "never probes the host login when a saved CLI connection is %s",
  async (failure) => {
    const saved = {
      id: "fixture",
      userId: "member",
      provider: "antigravity-cli",
      secretId: "secret",
    };
    const probe = vi.fn(async () => ({ models: [{ id: "model" }], defaultModelId: "model" }));
    const deps = {
      env: {},
      prisma: {
        space: { findUniqueOrThrow: async () => ({ organization: { allowPersonalModels: true } }) },
        user: { count: async () => 1 },
        deploymentSettings: { findUnique: async () => null },
        userModelCredential: { findFirst: async () => saved },
        secret: {
          findFirst: async () => (failure === "missing" ? null : { ciphertext: "fixture" }),
        },
      },
      personalCli: { hostEligible: () => true, probe },
      secrets: {
        load: async () => {
          if (failure === "outage") throw new SecretStoreUnavailableError();
          if (failure === "unreadable") throw new Error("cannot decrypt");
          if (failure === "empty catalog")
            return JSON.stringify({ kind: "cli", profileId: "profile" });
          return "fixture-key";
        },
      },
    } as unknown as RouterDeps;
    const connector = createModelConnector(deps, {} as CodexLiveCatalog);
    await expect(
      connector.verifyModelConnection(
        { userId: "member", spaceId: "space" } as Actor,
        ModelConnectInputSchema.parse({
          provider: saved.provider,
          credentialId: saved.id,
          modelId: "model",
          cli: true,
        }),
        undefined,
      ),
    ).rejects.toMatchObject({
      constructor: ClientError,
      code: failure === "outage" ? "SERVICE_UNAVAILABLE" : "BAD_REQUEST",
    });
    expect(probe).not.toHaveBeenCalled();
  },
);

it.each([{ maxTokens: 4096 }, { contextWindow: 65536 }])(
  "refuses legacy personal CLI limits %o",
  async (limits) => {
    const saved = {
      id: "fixture",
      userId: "member",
      provider: "antigravity-cli",
      secretId: "secret",
    };
    const deps = {
      env: {},
      prisma: {
        space: { findUniqueOrThrow: async () => ({ organization: { allowPersonalModels: true } }) },
        userModelCredential: { findFirst: async () => saved },
        secret: { findFirst: async () => ({ ciphertext: "fixture" }) },
      },
      secrets: {
        load: async () =>
          JSON.stringify({ kind: "cli", profileId: "profile", enabledModelIds: ["model"] }),
      },
    } as unknown as RouterDeps;
    const connector = createModelConnector(deps, {} as CodexLiveCatalog);
    await expect(
      connector.verifyModelConnection(
        { userId: "member", spaceId: "space" } as Actor,
        ModelConnectInputSchema.parse({
          provider: saved.provider,
          credentialId: saved.id,
          modelId: "model",
          cli: true,
          ...limits,
        }),
        undefined,
      ),
    ).rejects.toMatchObject({
      constructor: ClientError,
      kind: "BAD_REQUEST",
      message: "This connection manages its own model settings.",
    });
  },
);

it("keeps the saved CLI profile and its thinking levels without probing the host", async () => {
  const saved = {
    id: "fixture",
    userId: "member",
    provider: "antigravity-cli",
    secretId: "secret",
  };
  const profile = {
    kind: "cli",
    profileId: "profile",
    enabledModelIds: ["one", "two"],
    modelThinkingLevels: { two: ["low", "high"] },
  };
  const probe = vi.fn();
  const noPins = { findMany: async () => [] };
  const deps = {
    env: {},
    prisma: {
      space: { findUniqueOrThrow: async () => ({ organization: { allowPersonalModels: true } }) },
      userModelCredential: { findFirst: async () => saved },
      secret: { findFirst: async () => ({ ciphertext: "fixture" }) },
      bot: noPins,
      routine: noPins,
      userModelRoleChoice: noPins,
      spaceModelRoleChoice: noPins,
    },
    personalCli: { hostEligible: () => true, probe },
    secrets: { load: async () => JSON.stringify(profile) },
  } as unknown as RouterDeps;
  const connector = createModelConnector(deps, {} as CodexLiveCatalog);
  const result = await connector.verifyModelConnection(
    { userId: saved.userId, spaceId: "space" } as Actor,
    ModelConnectInputSchema.parse({
      provider: saved.provider,
      credentialId: saved.id,
      modelId: "two",
      scope: "account",
      cli: true,
    }),
    undefined,
  );
  expect(result.modelId).toBe("two");
  expect(JSON.parse(result.plaintext)).toMatchObject({
    ...profile,
    enabledModelIds: ["two", "one"],
  });
  expect(probe).not.toHaveBeenCalled();
});
