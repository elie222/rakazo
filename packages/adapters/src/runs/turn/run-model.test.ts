import type { ModelSettings } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import { expect, it } from "vitest";
import { serializeModelSecret } from "../../models/model-secret.js";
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

it("carries each model's own trim threshold to its run model fields", async () => {
  const credential = {
    id: "connection-fixture",
    secretId: "secret-fixture",
    provider: "openai-compatible",
    defaultModel: "main",
  };
  const trim = async (modelId: string, models?: Record<string, ModelSettings>) => {
    const secret = serializeModelSecret({
      kind: "openai_compatible",
      apiKey: "fixture-key",
      baseUrl: "https://models.example.com/v1",
      enabledModelIds: ["main", "fallback", "unset"],
      models,
    });
    const deps = {
      billingEnabled: false,
      prisma: {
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
    return resolvedModelRunFields(key).contextTrimPercent;
  };
  const models = {
    main: { contextTrimPercent: 80 as const },
    fallback: { contextTrimPercent: 50 as const },
  };
  expect(await trim("main", models)).toBe(80);
  expect(await trim("fallback", models)).toBe(50);
  expect(await trim("unset")).toBeUndefined();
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
