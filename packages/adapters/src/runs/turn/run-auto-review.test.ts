import type { AgentRunRequest, AutoReviewRequest } from "@autobots/adapter-kit";
import { afterEach, expect, it, vi } from "vitest";
import type { AutoReviewCandidate } from "../../approvals/auto-review-backups.js";
import { reviewWithBackups } from "../../approvals/auto-review-backups.js";
import type * as ModelSelection from "../../models/model-selection.js";
import { findConnectedModelCredential } from "../../models/model-selection.js";
import { resolveRuntimeModel } from "../../runtime/pi/pi-runtime-models.js";
import type { ExecutorDeps } from "../executor/executor-deps.js";
import { autoReviewCheckerProvider } from "./run-auto-review.js";
import type * as RunModel from "./run-model.js";
import { resolveModelKey } from "./run-model.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

vi.mock("../../models/model-selection.js", async (importOriginal) => ({
  ...(await importOriginal<typeof ModelSelection>()),
  findConnectedModelCredential: vi.fn(async () => ({ id: "fixture-credential" })),
  hasHostedModelCredits: vi.fn(async () => false),
}));
vi.mock("./run-model.js", async (importOriginal) => ({
  ...(await importOriginal<typeof RunModel>()),
  resolveModelKey: vi.fn(async () => ({
    apiKey: "fixture-model-key",
    projectId: "example-project",
    region: "global",
  })),
}));

it("keeps project routing from the saved checker connection through the runtime request", async () => {
  const run = vi.fn(async function* (request: AgentRunRequest) {
    expect(resolveRuntimeModel(request.model).model?.baseUrl).toBe(
      "https://aiplatform.googleapis.com/v1/projects/example-project/locations/global",
    );
    yield { type: "done", text: '{"decision":"ask","reason":"Requires review."}' };
  });
  const deps = {
    prisma: {},
    secretStore: {},
    runtime: { describe: () => ({ capabilities: { scripted: false } }), run },
  } as unknown as ExecutorDeps;
  const provider = await autoReviewCheckerProvider(
    deps,
    {
      runId: "run-fixture",
      spaceId: "space-fixture",
      userId: "user-fixture",
      botId: "bot-fixture",
      threadId: "thread-fixture",
      operationId: "auto-review:run-fixture:effect-fixture",
    },
    { memberChecker: true, registerSecrets: vi.fn() },
    { provider: "google-vertex", model: "gemini-4-hydrogen" },
  );
  const result = await provider.review(
    {
      toolName: "fixture_action",
      connectorKind: "fixture",
      args: {},
      userTask: "Review this action",
      botDescription: "Test bot",
      matchingRules: [],
    },
    {
      operationId: "review-fixture",
      traceId: "review-fixture",
      spaceId: "space-fixture",
      userId: "user-fixture",
      signal: new AbortController().signal,
    },
  );
  expect(result).toMatchObject({ decision: "ask" });
  expect(run).toHaveBeenCalledOnce();
  expect(run.mock.calls[0]?.[0].model).toMatchObject({
    projectId: "example-project",
    region: "global",
    apiKey: "fixture-model-key",
  });
});

it("preserves personal authentication for a legacy hosted deployment checker", async () => {
  vi.mocked(findConnectedModelCredential).mockClear();
  const deps = { prisma: {}, secretStore: {} } as unknown as ExecutorDeps;
  await autoReviewCheckerProvider(
    deps,
    {
      runId: "run",
      spaceId: "space",
      userId: "user",
      botId: "bot",
      threadId: "thread",
      operationId: "auto-review:run:effect",
    },
    { memberChecker: false, registerSecrets: vi.fn() },
    { provider: "google-vertex", model: "gemini-4-hydrogen" },
  );
  expect(findConnectedModelCredential).toHaveBeenCalledOnce();
  expect(resolveModelKey).toHaveBeenLastCalledWith(
    deps,
    "user",
    "space",
    expect.objectContaining({ id: "fixture-credential" }),
    "google-vertex",
    "gemini-4-hydrogen",
    expect.any(Function),
    expect.objectContaining({ requireStoredSecret: false }),
  );
});

it("keeps a personal decision connection when hosted auth is unavailable", async () => {
  vi.stubEnv("OPENROUTER_API_KEY", "");
  vi.mocked(findConnectedModelCredential).mockClear();
  const deps = { prisma: {}, secretStore: {} } as unknown as ExecutorDeps;
  await autoReviewCheckerProvider(
    deps,
    {
      runId: "run",
      spaceId: "space",
      userId: "user",
      botId: "bot",
      threadId: "thread",
      operationId: "auto-review:run:effect",
    },
    { memberChecker: false, registerSecrets: vi.fn() },
    { provider: "openrouter", model: "typesafe/jev-1.14" },
  );
  expect(findConnectedModelCredential).toHaveBeenCalledOnce();
  expect(resolveModelKey).toHaveBeenLastCalledWith(
    deps,
    "user",
    "space",
    expect.objectContaining({ id: "fixture-credential" }),
    "openrouter",
    "typesafe/jev-1.14",
    expect.any(Function),
    expect.objectContaining({ requireStoredSecret: false }),
  );
});

it("retains direct self-hosted checker usage in the customer usage view", async () => {
  vi.stubEnv("AUTOBOTS_AUTO_REVIEW_PROVIDER", "jev");
  vi.stubEnv("TYPESAFE_API_KEY", "fake-direct-checker-key");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        answers: { decision: { type: "choice", choice: "pass", confidence: 0.99 } },
        usage: { input_tokens: 100, output_tokens: 0, cost: 0.0001 },
      }),
    ),
  );
  const createMany = vi.fn();
  const tx = { usageRecord: { createMany }, modelCreditEntry: { findUnique: async () => null } };
  const deps = {
    prisma: { $transaction: async (work: (value: unknown) => unknown) => work(tx) },
  } as unknown as ExecutorDeps;
  const scope = {
    runId: "run",
    spaceId: "space",
    userId: "user",
    botId: "bot",
    threadId: "thread",
    operationId: "auto-review:run:effect",
  };
  const checker = await autoReviewCheckerProvider(
    deps,
    scope,
    { memberChecker: false, registerSecrets: vi.fn() },
    { provider: "jev", model: "jev-latest" },
  );
  await checker.review(
    {
      toolName: "test_action",
      connectorKind: "test",
      args: {},
      userTask: "Synthetic task",
      botDescription: "Test bot",
      matchingRules: [],
    },
    {
      operationId: "review",
      traceId: "review",
      spaceId: "space",
      userId: "user",
      signal: new AbortController().signal,
    },
  );
  expect(createMany).toHaveBeenCalledWith(
    expect.objectContaining({
      data: [
        expect.objectContaining({
          fundingSource: "customer",
          provider: "typesafe",
          costUsd: 0.0001,
          operationId: "auto-review:run:effect",
        }),
      ],
    }),
  );
});

it.each([
  ["typesafe", "jev-1.14", "https://api.typesafe.ai/v1/systemone", "personal"],
  ["typesafe", "jev-latest", "https://api.typesafe.ai/v1/systemone", "personal"],
  ["typesafe", "jev-latest", "https://api.typesafe.ai/v1/systemone", "self-hosted"],
  ["openrouter", "typesafe/jev-1.14", "https://openrouter.ai/api/alpha/decisions", "self-hosted"],
  ["openrouter", "typesafe/jev-1.14", "https://openrouter.ai/api/alpha/decisions", "personal"],
])(
  "sends a %s checker key only to its own endpoint (%s)",
  async (providerId, model, endpoint, funding) => {
    const personal = funding === "personal";
    if (!personal) vi.mocked(findConnectedModelCredential).mockResolvedValueOnce(null);
    vi.stubEnv("OPENROUTER_API_KEY", "fake-openrouter-operator-key");
    vi.stubEnv("TYPESAFE_API_KEY", "fake-typesafe-operator-key");
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      return Response.json({
        answers: Object.fromEntries(
          Object.entries(body.questions).map(([id]) => [
            id,
            {
              type: "choice",
              choice: "ask",
              confidence: 1,
            },
          ]),
        ),
        usage: { input_tokens: 10, output_tokens: 0, cost: 0.001 },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const registerSecrets = vi.fn();
    const createUsage = vi.fn();
    const deps = {
      prisma: {
        $transaction: async (work: (tx: unknown) => unknown) =>
          work({
            usageRecord: { createMany: createUsage, updateMany: vi.fn() },
            modelCreditEntry: { findUnique: async () => null },
          }),
      },
      secretStore: {},
    } as unknown as ExecutorDeps;
    const checker = await autoReviewCheckerProvider(
      deps,
      {
        runId: "run",
        spaceId: "space",
        userId: "user",
        botId: "bot",
        threadId: "thread",
        operationId: "auto-review:run:effect",
      },
      { memberChecker: personal, registerSecrets },
      { provider: providerId, model },
    );
    await checker.review(
      {
        toolName: "fixture_action",
        connectorKind: "fixture",
        args: {},
        userTask: "Review action",
        botDescription: "Fixture bot",
        matchingRules: [],
      },
      {
        operationId: "review",
        traceId: "review",
        spaceId: "space",
        userId: "user",
        signal: new AbortController().signal,
      },
    );
    if (!personal)
      expect(registerSecrets).toHaveBeenCalledWith([`fake-${providerId}-operator-key`]);
    expect(createUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [expect.objectContaining({ fundingSource: "customer" })],
      }),
    );
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledWith(
      endpoint,
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: `Bearer ${personal ? "fixture-model-key" : `fake-${providerId}-operator-key`}`,
        }),
      }),
    );
  },
);

const reviewRequest: AutoReviewRequest = {
  toolName: "fixture_action",
  connectorKind: "fixture",
  args: {},
  userTask: "Review action",
  botDescription: "Fixture bot",
  matchingRules: [],
};
const reviewContext = {
  operationId: "review",
  traceId: "review",
  spaceId: "space",
  userId: "user",
  signal: new AbortController().signal,
};
const reviewScope = {
  runId: "run",
  spaceId: "space",
  userId: "user",
  botId: "bot",
  threadId: "thread",
  operationId: "auto-review:run:effect",
};

function reviewEachCandidate(deps: ExecutorDeps) {
  return async (candidate: AutoReviewCandidate) => {
    const provider = await autoReviewCheckerProvider(
      deps,
      reviewScope,
      { memberChecker: candidate.role !== "default", registerSecrets: vi.fn() },
      candidate,
    );
    return provider.review(reviewRequest, reviewContext);
  };
}

it("names a decision reviewer built without a key as an authentication failure", async () => {
  vi.mocked(resolveModelKey).mockResolvedValueOnce({ apiKey: "" } as never);
  const deps = { prisma: {}, secretStore: {} } as unknown as ExecutorDeps;
  const result = await reviewWithBackups(
    [{ provider: "openrouter", model: "typesafe/jev-1.14", role: "member" }],
    reviewEachCandidate(deps),
    new AbortController().signal,
  );
  expect(result).toMatchObject({ decision: "error", reason: "Checker could not authenticate." });
});

const checkerDeps = {
  prisma: {},
  secretStore: {},
  runtime: { describe: () => ({ capabilities: { scripted: false } }), run: vi.fn() },
} as unknown as ExecutorDeps;

it("keeps a decision-model checker on a data-retention connection to hosts that retain nothing", async () => {
  vi.mocked(resolveModelKey).mockResolvedValueOnce({
    apiKey: "fixture-model-key",
    zeroDataRetention: true,
  } as Awaited<ReturnType<typeof resolveModelKey>>);
  const fetchMock = vi.fn<typeof fetch>(async () =>
    Response.json({
      answers: { decision: { type: "choice", choice: "pass", confidence: 0.99 } },
    }),
  );
  vi.stubGlobal("fetch", fetchMock);
  const provider = await autoReviewCheckerProvider(
    checkerDeps,
    reviewScope,
    { memberChecker: true, registerSecrets: vi.fn() },
    { provider: "openrouter", model: "typesafe/jev-1.14" },
  );
  await provider.review(reviewRequest, reviewContext);
  expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({
    model: "typesafe/jev-1.14",
    provider: { zdr: true },
  });
});

it("refuses a decision-model checker whose host cannot restrict data retention", async () => {
  vi.mocked(resolveModelKey).mockResolvedValueOnce({
    apiKey: "fixture-model-key",
    zeroDataRetention: true,
  } as Awaited<ReturnType<typeof resolveModelKey>>);
  await expect(
    autoReviewCheckerProvider(
      checkerDeps,
      reviewScope,
      { memberChecker: true, registerSecrets: vi.fn() },
      { provider: "typesafe", model: "jev-1.14" },
    ),
  ).rejects.toMatchObject({
    code: "DATA_RETENTION_UNSUPPORTED",
    message: expect.stringContaining("cannot restrict data retention"),
  });
});

it("still builds a decision-model checker when data retention is not restricted", async () => {
  await expect(
    autoReviewCheckerProvider(
      checkerDeps,
      reviewScope,
      { memberChecker: true, registerSecrets: vi.fn() },
      { provider: "openrouter", model: "typesafe/jev-1.14" },
    ),
  ).resolves.toBeDefined();
});

it("passes the data retention choice and who pays to a language-model checker", async () => {
  const run = vi.fn(async function* (_request: AgentRunRequest) {
    yield { type: "done", text: '{"decision":"ask","reason":"Requires review."}' };
  });
  vi.mocked(resolveModelKey).mockResolvedValueOnce({
    apiKey: "fixture-model-key",
    zeroDataRetention: true,
    billing: "api_key",
  } as Awaited<ReturnType<typeof resolveModelKey>>);
  const provider = await autoReviewCheckerProvider(
    {
      ...checkerDeps,
      runtime: { describe: () => ({ capabilities: { scripted: false } }), run },
    } as unknown as ExecutorDeps,
    reviewScope,
    { memberChecker: true, registerSecrets: vi.fn() },
    { provider: "openrouter", model: "example/model" },
  );
  await provider.review(reviewRequest, reviewContext);
  expect(run.mock.calls[0]?.[0].model).toMatchObject({
    zeroDataRetention: true,
    billing: "api_key",
  });
});
