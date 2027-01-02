import type { ModelSettings } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import { describe, expect, it, vi } from "vitest";
import { parseModelSecret, serializeModelSecret } from "../../models/model-secret.js";
import { withModelSettings } from "../../models/model-settings.js";
import { CodexCatalogCache } from "../../runtime/pi/models/pi-codex-catalog.js";
import { resolveRuntimeModel, thinkingLevelFor } from "../../runtime/pi/pi-runtime-models.js";
import type { ExecutorDeps } from "../executor/executor-deps.js";
import { resolvedModelRunFields, resolveModelKey } from "./run-model.js";

const resolved = { apiKey: "fixture-key", redact: [], callObserver: undefined, connectionId: "c" };

it("runs at the level the model's settings chose when the run chose none", () => {
  const withLevel = { ...resolved, reasoning: true, thinkingLevel: "max" as const };
  expect(resolvedModelRunFields(withLevel, null).thinkingLevel).toBe("max");
  expect(resolvedModelRunFields(withLevel).thinkingLevel).toBe("max");
  expect(resolvedModelRunFields(withLevel, "low").thinkingLevel).toBe("low");
  expect(resolvedModelRunFields(withLevel, "off").thinkingLevel).toBe("off");
  expect(resolvedModelRunFields(resolved, null).thinkingLevel).toBeNull();
});

it("runs a model at its own level, else at the one its connection keeps for that model", async () => {
  const credential = {
    id: "connection-fixture",
    secretId: "secret-fixture",
    provider: "openai-compatible",
    defaultModel: "served",
    thinkingLevel: "high",
  };
  const fields = async (modelId: string, models?: Record<string, ModelSettings>) => {
    const secret = serializeModelSecret({
      kind: "openai_compatible",
      apiKey: "fixture-key",
      baseUrl: "https://models.example.com/v1",
      apiProtocol: "responses",
      enabledModelIds: ["served", "other"],
      listedModels: { other: { reasoning: true, thinkingLevels: ["low", "high"] } },
      models,
    });
    const deps = {
      billingEnabled: false,
      prisma: {
        user: { findUnique: async () => null },
        secret: { findFirst: async () => ({ id: credential.secretId, ciphertext: "sealed" }) },
      },
      secretStore: { load: async () => secret },
    } as unknown as ExecutorDeps;
    const key = await resolveModelKey(
      deps,
      "user",
      "space",
      credential,
      credential.provider,
      modelId,
    );
    return resolvedModelRunFields(key);
  };
  expect((await fields("served")).thinkingLevel).toBe("high");
  const own = await fields("served", { served: { reasoning: true, thinkingLevel: "max" } });
  expect(own.thinkingLevel).toBe("max");
  const other = await fields("other");
  expect(other.thinkingLevel).toBeNull();
  const { model } = resolveRuntimeModel({ provider: credential.provider, id: "other", ...other });
  expect(thinkingLevelFor(model!)).toBe("high");
  expect(thinkingLevelFor(model!, "xhigh")).toBe("high");
  const overrides = { other: { apiProtocol: "anthropic-messages" as const } };
  const runtime = async (id: string) =>
    resolveRuntimeModel({ provider: credential.provider, id, ...(await fields(id, overrides)) })
      .model;
  expect((await runtime("served"))?.api).toBe("openai-responses");
  expect(await runtime("other")).toMatchObject({
    api: "anthropic-messages",
    baseUrl: "https://models.example.com",
  });
});

it("starts a statically allowed model while its cold account catalog is still loading", async () => {
  const credential = { id: "connection", secretId: "secret", provider: "openai-codex" };
  const secret = serializeModelSecret({
    kind: "oauth",
    credential: {
      type: "oauth",
      access: "fixture",
      refresh: "fixture",
      expires: Date.now() + 3600000,
      accountId: "acct",
    },
  });
  const pending = deferred<Response>();
  let started = false;
  const deps = {
    billingEnabled: false,
    prisma: {
      user: { findUnique: async () => null },
      secret: { findFirst: async () => ({ id: credential.secretId, ciphertext: "sealed" }) },
    },
    secretStore: { load: async () => secret },
    codexCatalog: new CodexCatalogCache({
      enabled: true,
      fetch: async () => {
        started = true;
        return pending.promise;
      },
    }),
  } as unknown as ExecutorDeps;
  try {
    const result = await resolveModelKey(
      deps,
      "user",
      "space",
      credential,
      credential.provider,
      "gpt-5.4",
    );
    expect(started).toBe(true);
    expect(result.apiKey).toBe("fixture");
  } finally {
    pending.resolve(new Response('{"models":[]}'));
  }
}, 2000);

describe("response timeout resolution", () => {
  const credential = {
    id: "connection-fixture",
    secretId: "secret-fixture",
    provider: "openai-compatible",
    defaultModel: "served",
  };

  async function resolvedTimeout(
    secret: string,
    accountMinutes: number | null,
    modelId = "served",
  ) {
    const deps = {
      billingEnabled: false,
      prisma: {
        user: {
          findUnique: async ({ select }: { select: { modelResponseTimeoutMinutes: true } }) =>
            select.modelResponseTimeoutMinutes
              ? { modelResponseTimeoutMinutes: accountMinutes }
              : null,
        },
        secret: {
          findFirst: async () => ({ id: credential.secretId, ciphertext: "sealed" }),
        },
      },
      secretStore: { load: async () => secret },
    } as unknown as ExecutorDeps;
    const key = await resolveModelKey(
      deps,
      "user",
      "space",
      credential,
      credential.provider,
      modelId,
    );
    return resolvedModelRunFields(key).responseTimeoutMs;
  }

  const timeoutSecret = (options: {
    connection?: number;
    models?: Record<string, ModelSettings>;
  }) =>
    serializeModelSecret({
      kind: "openai_compatible",
      apiKey: "fixture-key",
      baseUrl: "https://models.example.com/v1",
      enabledModelIds: ["served", "other"],
      ...(options.connection !== undefined ? { responseTimeoutMinutes: options.connection } : {}),
      ...(options.models ? { models: options.models } : {}),
    });

  it("prefers the model's timeout, then the connection's, then the account's", async () => {
    const minute = 60_000;
    expect(
      await resolvedTimeout(
        timeoutSecret({ connection: 5, models: { served: { responseTimeoutMinutes: 3 } } }),
        10,
      ),
    ).toBe(3 * minute);
    expect(await resolvedTimeout(timeoutSecret({ connection: 5 }), 10)).toBe(5 * minute);
    expect(await resolvedTimeout(timeoutSecret({}), 10)).toBe(10 * minute);
    expect(await resolvedTimeout(timeoutSecret({}), null)).toBeUndefined();
  });

  it("falls back one level when each timeout is cleared", async () => {
    const minute = 60_000;
    const withModel = parseModelSecret(
      timeoutSecret({ connection: 5, models: { served: { responseTimeoutMinutes: 3 } } }),
    );
    const clearedModel = withModelSettings(withModel, "served", {});
    expect(await resolvedTimeout(serializeModelSecret(clearedModel), 10)).toBe(5 * minute);
    expect(await resolvedTimeout(timeoutSecret({}), 10)).toBe(10 * minute);
    expect(await resolvedTimeout(timeoutSecret({}), null)).toBeUndefined();
  });

  it("fills the organization connection and deployment funding paths", async () => {
    const minute = 60_000;
    const organizationSecret = serializeModelSecret({
      kind: "api_key",
      key: "fake-org-key",
      responseTimeoutMinutes: 4,
    });
    const organizationDeps = (secret: string, accountMinutes: number | null) =>
      ({
        billingEnabled: false,
        prisma: {
          user: {
            findUnique: async () => ({ modelResponseTimeoutMinutes: accountMinutes }),
          },
          organizationModelConnection: {
            findFirst: async () => ({
              secretId: "org-secret",
              ciphertext: "org-sealed",
              supportsImages: false,
            }),
          },
        },
        secretStore: { load: async () => secret },
      }) as unknown as ExecutorDeps;
    const organization = await resolveModelKey(
      organizationDeps(organizationSecret, 10),
      "user",
      "space",
      null,
      "anthropic",
      "claude-sonnet-5",
      undefined,
      { connectionId: "organization:team" },
    );
    expect(resolvedModelRunFields(organization).responseTimeoutMs).toBe(4 * minute);
    const inheritedOrganization = await resolveModelKey(
      organizationDeps(JSON.stringify({ kind: "api_key", key: "fake-org-key" }), 10),
      "user",
      "space",
      null,
      "anthropic",
      "claude-sonnet-5",
      undefined,
      { connectionId: "organization:team" },
    );
    expect(resolvedModelRunFields(inheritedOrganization).responseTimeoutMs).toBe(10 * minute);

    vi.stubEnv("PI_DEFAULT_PROVIDER", "anthropic");
    vi.stubEnv("PI_DEFAULT_MODEL", "claude-sonnet-5");
    try {
      const deploymentDeps = {
        billingEnabled: false,
        deploymentModelKey: "fake-deployment-key",
        prisma: {
          user: {
            findUnique: async () => ({ modelResponseTimeoutMinutes: 10 }),
          },
        },
      } as unknown as ExecutorDeps;
      const deployment = await resolveModelKey(
        deploymentDeps,
        "user",
        "space",
        null,
        "anthropic",
        "claude-sonnet-5",
      );
      expect(resolvedModelRunFields(deployment).responseTimeoutMs).toBe(10 * minute);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("fills the hosted credits funding path from the connection or account", async () => {
    const minute = 60_000;
    const offering = {
      id: "offering-example",
      connectionId: "operator-connection",
      provider: "anthropic",
      modelId: "claude-sonnet-5",
      price: { input: 1, output: 2, cacheRead: 0, cacheWrite: 1 },
    };
    vi.stubEnv(
      "MODEL_CREDIT_OFFERINGS",
      JSON.stringify({ defaultOfferingId: offering.id, offerings: [offering] }),
    );
    try {
      const creditsDeps = (secret: string, accountMinutes: number | null) =>
        ({
          billingEnabled: true,
          prisma: {
            user: {
              findUnique: async () => ({ modelResponseTimeoutMinutes: accountMinutes }),
            },
            userModelCredential: {
              findUnique: async () => ({
                id: offering.connectionId,
                provider: offering.provider,
                userId: "operator-example",
                secretId: "operator-secret",
              }),
              findFirst: async () => null,
            },
            userModelPreference: { findFirst: async () => null },
            space: {
              findFirst: async () => ({
                organization: { modelCredits: { mode: "credits", balanceMicros: 1_000_000n } },
              }),
              findUnique: async () => ({ organizationId: "organization-example" }),
            },
            member: { findUnique: async () => ({ role: "owner" }) },
            modelCreditAccount: {
              upsert: async () => ({
                mode: "credits",
                balanceMicros: 1_000_000n,
                grantSpentAt: null,
              }),
            },
            secret: {
              findFirst: async () => ({
                id: "operator-secret",
                ciphertext: "operator-secret",
              }),
            },
            organizationModelConnection: { findFirst: async () => null },
          },
          secretStore: { load: async () => secret },
        }) as unknown as ExecutorDeps;
      const connectionTimeout = await resolveModelKey(
        creditsDeps(
          serializeModelSecret({
            kind: "api_key",
            key: "fake-operator-key",
            responseTimeoutMinutes: 4,
          }),
          10,
        ),
        "user",
        "space",
        null,
        offering.provider,
        offering.modelId,
        undefined,
        { creditOfferingId: offering.id },
      );
      expect(resolvedModelRunFields(connectionTimeout).responseTimeoutMs).toBe(4 * minute);
      const inherited = await resolveModelKey(
        creditsDeps(JSON.stringify({ kind: "api_key", key: "fake-operator-key" }), 10),
        "user",
        "space",
        null,
        offering.provider,
        offering.modelId,
        undefined,
        { creditOfferingId: offering.id },
      );
      expect(resolvedModelRunFields(inherited).responseTimeoutMs).toBe(10 * minute);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

it("forwards cyberAccessProgram through resolvedModelRunFields for Daybreak runs", async () => {
  const credential = { id: "connection", secretId: "secret", provider: "openai-codex" };
  const secret = serializeModelSecret({
    kind: "oauth",
    daybreak: true,
    credential: {
      type: "oauth",
      access: "fixture",
      refresh: "fixture",
      expires: Date.now() + 3600000,
      accountId: "acct",
    },
  });
  const deps = {
    billingEnabled: false,
    prisma: {
      user: { findUnique: async () => null },
      secret: { findFirst: async () => ({ id: credential.secretId, ciphertext: "sealed" }) },
    },
    secretStore: { load: async () => secret },
    codexCatalog: {
      read: async () => [
        {
          slug: "gpt-6.2-sol",
          reasoningEfforts: ["medium"],
          supportsFastTier: false,
          cyberAccessPrograms: ["standard" as const, "daybreak_blue" as const],
        },
      ],
    },
  } as unknown as ExecutorDeps;
  const resolved = await resolveModelKey(
    deps,
    "user",
    "space",
    credential,
    credential.provider,
    "gpt-6.2-sol",
  );
  expect(resolvedModelRunFields(resolved).cyberAccessProgram).toBe("daybreak_blue");
});
