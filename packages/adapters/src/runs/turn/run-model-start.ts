import type { AgentRunModel, AgentRunRequest } from "@rakazo/adapter-kit";
import { isModelCredentialRejected } from "@rakazo/adapter-kit";
import type { ModelRoleChoice, ModelRoleSettings } from "@rakazo/contracts";
import { creditOfferingFromConnectionId, modelRoleConnectionId } from "@rakazo/contracts";
import {
  isTimeoutError,
  MISSING_MODEL_RUN_ERROR,
  MODEL_ACCESS_REQUIRED_RUN_ERROR,
} from "@rakazo/core";
import { memberHasModelAccess } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { inboundModelRefusal } from "../../cli-models/agent-clis.js";
import { HostedModelCreditsRequiredError } from "../../models/credits/model-credit-observer.js";
import type { SavedDeploymentModel } from "../../models/deployment-model.js";
import { withoutDeclinedModels } from "../../models/model-ai-recipient.js";
import type { DeploymentModelDefaults } from "../../models/model-roles.js";
import {
  effectiveModelRole,
  ORGANIZATION_MODEL_CONNECTION_PREFIX,
  withModelDefaults,
} from "../../models/model-roles.js";
import { isRetiredModelCredentialError } from "../../runtime/pi/models/pi-oauth.js";
import type { ExecutorDeps } from "../executor/executor-deps.js";
import {
  isTerminalModelSetupError,
  modelCreditBillingEnabled,
  modelSetupFailureReason,
  resolveConnectedModelKey,
  resolveModelKey,
} from "./run-model.js";

/** The run's backup models, loaded once, and the first of them that starts. */
export function runModelBackups(
  deps: ExecutorDeps,
  run: {
    id: string;
    userId: string;
    spaceId: string;
    modelPinned: boolean;
    trigger: string;
    messagingAuthorId?: string | null;
  },
  defaults: DeploymentModelDefaults,
  scripted: boolean,
  registerSecrets: (values: string[]) => void,
  fixedPrimaryConnection = false,
  mainRole?: ModelRoleSettings,
) {
  let backupChoices: Promise<ModelRoleChoice[]> | undefined;
  // Keep model and connection pins through both startup and mid-turn fallback.
  const load = () =>
    (backupChoices ??=
      scripted || run.modelPinned || fixedPrimaryConnection
        ? Promise.resolve([])
        : (mainRole
            ? Promise.resolve(withModelDefaults(mainRole, "main", defaults))
            : effectiveModelRole(deps.prisma, run, "main", defaults)
          )
            .then(({ backups }) => {
              // Startup and mid-turn fallback must agree before resolving a login.
              const external =
                run.trigger === "webhook" ||
                (run.trigger === "messaging" && run.messagingAuthorId !== run.userId);
              const eligible = external
                ? backups.filter((choice) => !inboundModelRefusal(choice.provider))
                : backups;
              return withoutDeclinedModels(deps, run, eligible);
            })
            .catch((error: unknown) => {
              getLogger().warn("Backup models could not be loaded", {
                runId: run.id,
                reason: isTimeoutError(error) ? "timeout" : "load_failed",
                error,
              });
              return [];
            }));
  // Backups that could not start here are not offered again once the model runs.
  const unavailable = new Set<ModelRoleChoice>();
  // A main model with no connection, or whose provider refused its sign-in, runs on the
  // first backup that starts. A pinned run asked for its model and keeps it.
  const startOnBackup = async (primary?: {
    provider?: string | null;
    id?: string | null;
    reason?: string;
  }) => {
    let skippedBackups = 0;
    for (const choice of await load()) {
      try {
        const backup = await resolveConnectedModelKey(
          deps,
          run,
          choice.provider,
          choice.modelId,
          registerSecrets,
          true,
          modelRoleConnectionId(choice),
        );
        getLogger().warn("model.primary_unavailable.backup_used", {
          runId: run.id,
          "model.provider": choice.provider,
          "model.id": choice.modelId,
          ...(primary?.provider ? { "primary_model.provider": primary.provider } : {}),
          ...(primary?.id ? { "primary_model.id": primary.id } : {}),
          reason: primary?.reason ?? "primary_unavailable",
          ...(skippedBackups > 0 ? { skippedBackups } : {}),
        });
        return {
          provider: choice.provider,
          id: choice.modelId,
          credential: backup.credential,
          thinkingLevel: (choice.thinkingLevel ??
            null) as AgentRunRequest["model"]["thinkingLevel"],
          resolved: backup.resolved,
        };
      } catch {
        // Resolver errors can carry credential details, so only the outcome is kept.
        skippedBackups += 1;
        unavailable.add(choice);
      }
    }
    return undefined;
  };
  return { load, unavailable, startOnBackup };
}

export function restoredModelSelection(model: AgentRunModel) {
  const { provider, id, thinkingLevel, connectionId, fixedPersonalConnection } = model;
  return { provider, id, thinkingLevel, connectionId, fixedPersonalConnection, credential: null };
}

/**
 * The model a run starts on: its selected model, else the first backup that starts. Returns the
 * failure to record on the run when none can start; a credential refusal worth retrying throws.
 */
export async function startRunModel(
  deps: ExecutorDeps,
  run: { userId: string; spaceId: string },
  selected: {
    provider: string | null | undefined;
    id: string | null | undefined;
    credential: Awaited<ReturnType<typeof resolveConnectedModelKey>>["credential"];
    thinkingLevel: AgentRunRequest["model"]["thinkingLevel"];
    connectionId?: string;
    fixedPersonalConnection?: boolean;
    adminSettings?: SavedDeploymentModel | null;
  },
  restored: { main: AgentRunModel; computer?: AgentRunModel } | undefined,
  backups: ReturnType<typeof runModelBackups>,
  registerSecrets: (values: string[]) => void,
) {
  const pinned = restored?.main;
  const modelAccessDenied = async () =>
    (await modelCreditBillingEnabled(deps)) && !(await memberHasModelAccess(deps.prisma, run));
  let start: Awaited<ReturnType<typeof backups.startOnBackup>>;
  let primaryFailure = { message: MISSING_MODEL_RUN_ERROR, accountFailure: true };
  let primaryReason = "no_primary_model";
  let retryPrimary: unknown;
  if (selected.provider && selected.id) {
    const connectionId = pinned?.connectionId ?? selected.connectionId;
    if (
      !connectionId?.startsWith(ORGANIZATION_MODEL_CONNECTION_PREFIX) &&
      (await modelAccessDenied())
    ) {
      return { failure: { message: MODEL_ACCESS_REQUIRED_RUN_ERROR, accountFailure: true } };
    }
    try {
      start = {
        provider: selected.provider,
        id: selected.id,
        credential: selected.credential,
        thinkingLevel: selected.thinkingLevel,
        resolved: pinned
          ? {
              ...pinned,
              connectionId: pinned.connectionId,
              apiKey: pinned.apiKey,
              callObserver: pinned.callObserver,
              oauth: pinned.oauth?.credential,
              persistOAuth: pinned.oauth?.persist,
              refreshOAuth: pinned.oauth?.refresh,
              retireOAuth: pinned.oauth?.retire,
              redact: [],
            }
          : await resolveModelKey(
              deps,
              run.userId,
              run.spaceId,
              selected.credential,
              selected.provider,
              selected.id,
              registerSecrets,
              {
                adminSettings: selected.adminSettings,
                connectionId: selected.connectionId,
                fixedPersonalConnection: selected.fixedPersonalConnection,
                creditOfferingId: creditOfferingFromConnectionId(selected.connectionId),
                requireStoredSecret: Boolean(
                  selected.connectionId && !creditOfferingFromConnectionId(selected.connectionId),
                ),
              },
            ),
      };
    } catch (error) {
      // An incompatible saved model or a dead (already retired) credential is a
      // configuration error: record it on the run rather than retrying setup.
      const terminal = isTerminalModelSetupError(error);
      if (!terminal && !isModelCredentialRejected(error)) throw error;
      primaryReason = modelSetupFailureReason(error);
      primaryFailure = {
        message: error instanceof Error ? error.message : "Connect the provider again.",
        accountFailure:
          error instanceof HostedModelCreditsRequiredError || isRetiredModelCredentialError(error),
      };
      if (!terminal) retryPrimary = error;
    }
  } else if (await modelAccessDenied()) {
    return { failure: { message: MISSING_MODEL_RUN_ERROR, accountFailure: true } };
  }
  start ??= await backups.startOnBackup({
    provider: selected.provider,
    id: selected.id,
    reason: primaryReason,
  });
  if (!start) {
    if (retryPrimary) throw retryPrimary;
    return { failure: primaryFailure };
  }
  return {
    start: {
      ...start,
      resolved: { ...start.resolved, fixedPersonalConnection: selected.fixedPersonalConnection },
    },
  };
}
