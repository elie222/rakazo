import type { AgentRuntimeEvent, AutoReviewProvider } from "@autobots/adapter-kit";
import { recordUsage } from "@autobots/db";
import type { AutoReviewChecker } from "../../approvals/auto-review.js";
import { autoReviewTimeoutMs, resolveAutoReviewProviderKind } from "../../approvals/auto-review.js";
import { createAutoReviewProvider } from "../../approvals/auto-review-factory.js";
import { CheckerConnectionUnavailableError } from "../../approvals/auto-review-failures.js";
import { DecisionAutoReviewProvider } from "../../approvals/decision-auto-review.js";
import { decisionModel } from "../../approvals/decision-models.js";
import { DataRetentionRefusedError } from "../../models/endpoints/data-retention.js";
import { findConnectedModelCredential } from "../../models/model-selection.js";
import type { ExecutorDeps } from "../executor/executor-deps.js";
import { resolveModelKey } from "./run-model.js";

/** The Auto Review provider that judges a run's action with one checker choice. */
export async function autoReviewCheckerProvider(
  deps: ExecutorDeps,
  scope: {
    runId: string;
    spaceId: string;
    userId: string;
    botId: string;
    threadId: string;
    /** Names the reviewed action on the review's usage records. */
    operationId: string;
  },
  options: {
    injectedReview?: AutoReviewProvider;
    memberChecker: boolean;
    registerSecrets: (values: string[]) => void;
  },
  checker: AutoReviewChecker,
): Promise<AutoReviewProvider> {
  const { runId, spaceId, userId, botId, threadId, operationId } = scope;
  const { injectedReview, memberChecker, registerSecrets } = options;
  if (injectedReview) return injectedReview;
  const deploymentChoice = !memberChecker && !checker.credentialId;
  const kind =
    memberChecker || (checker.provider !== "jev" && checker.provider !== "scripted")
      ? "llm"
      : resolveAutoReviewProviderKind();
  const reviewCredential =
    kind === "jev" || kind === "scripted"
      ? null
      : await findConnectedModelCredential(
          deps.prisma,
          deps.secretStore,
          { userId, spaceId },
          checker.provider,
          checker.model,
          { credentialId: checker.credentialId },
        );
  const onUsage = (event: Extract<AgentRuntimeEvent, { type: "usage" }>) =>
    recordUsage(deps.prisma, event, {
      spaceId,
      userId,
      botId,
      parentRunId: runId,
      runId,
      operationId,
      operationKind: "setup",
      fundingSource: "customer",
    });
  if (kind === "jev" || kind === "scripted") {
    return createAutoReviewProvider(kind, { onUsage });
  }
  if ((memberChecker || checker.credentialId) && !reviewCredential) {
    throw new CheckerConnectionUnavailableError();
  }
  const decision = decisionModel(checker.provider, checker.model);
  const deploymentKey =
    deploymentChoice && !reviewCredential ? decision?.deploymentApiKey(process.env) : undefined;
  if (deploymentKey) registerSecrets([deploymentKey]);
  const judgeKey = deploymentKey
    ? null
    : await resolveModelKey(
        deps,
        userId,
        spaceId,
        reviewCredential,
        checker.provider,
        checker.model,
        registerSecrets,
        {
          requireStoredSecret: Boolean(checker.credentialId),
        },
      );
  if (decision && judgeKey?.zeroDataRetention && !decision.dataRetentionControl) {
    throw new DataRetentionRefusedError("Selected checker cannot restrict data retention");
  }
  if (decision)
    return new DecisionAutoReviewProvider({
      provider: decision.create({
        apiKey: deploymentKey ?? judgeKey?.apiKey ?? "",
        ...(judgeKey?.zeroDataRetention ? { zeroDataRetention: true } : {}),
        onUsage,
      }),
      providerId: checker.provider,
      model: checker.model,
      calibration: decision.calibration,
    });
  if (!judgeKey) throw new CheckerConnectionUnavailableError();
  return createAutoReviewProvider("llm", {
    llm: {
      onUsage,
      runtime: deps.runtime,
      checker,
      apiKey: judgeKey.oauth ? undefined : judgeKey.apiKey,
      billing: judgeKey.billing,
      accountId: judgeKey.accountId,
      gatewayId: judgeKey.gatewayId,
      projectId: judgeKey.projectId,
      region: judgeKey.region,
      zeroDataRetention: judgeKey.zeroDataRetention,
      baseUrl: judgeKey.baseUrl,
      headers: judgeKey.headers,
      allowPrivateEndpoint: judgeKey.allowPrivateEndpoint,
      cacheCapabilities: judgeKey.cacheCapabilities,
      contextWindow: judgeKey.contextWindow,
      maxTokens: judgeKey.maxTokens,
      reasoning: judgeKey.reasoning,
      oauth: judgeKey.oauth
        ? {
            credential: judgeKey.oauth,
            persist: judgeKey.persistOAuth,
            refresh: judgeKey.refreshOAuth,
            retire: judgeKey.retireOAuth,
          }
        : undefined,
      runId,
      spaceId,
      userId,
      botId,
      threadId,
      timeoutMs: autoReviewTimeoutMs(),
    },
  });
}
