import type { AgentRunRequest, AgentRuntime, SecretStore } from "@rakazo/adapter-kit";
import { modelRoleConnectionId } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { runAsTenant } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { modelCreditOfferings } from "../../model-credits/offerings.js";
import { resolveDeploymentModel } from "../../models/deployment-model.js";
import { effectiveModelRole } from "../../models/model-roles.js";
import { modelBilling } from "../../models/model-secret.js";
import type { ExecutorDeps } from "../../runs/executor/executor-deps.js";
import { modelCreditBillingEnabled, resolveConnectedRunModel } from "../../runs/turn/run-model.js";
import type { CodexLiveCatalog } from "../../runtime/pi/models/pi-codex-catalog.js";

export interface ResolveDreamModelDeps {
  prisma: PrismaClient;
  runtime: AgentRuntime;
  secretStore?: SecretStore;
  billingEnabled?: boolean;
  deploymentModelKey?: string;
  deploymentModelConfigured?: boolean;
  codexCatalog?: CodexLiveCatalog;
  mcpAllowPrivateEndpoint?: boolean;
  env?: NodeJS.ProcessEnv;
  resolveModel?: (scope: {
    userId: string;
    spaceId: string;
    botId?: string;
  }) => Promise<AgentRunRequest["model"]>;
}

function hasModelRoleDelegates(prisma: PrismaClient): boolean {
  const candidate = prisma as unknown as {
    spaceModelRoleChoice?: { findMany?: unknown };
    userModelRoleChoice?: { findMany?: unknown };
    spaceSettingOverride?: { findUnique?: unknown };
  };
  return (
    typeof candidate.spaceModelRoleChoice?.findMany === "function" &&
    typeof candidate.userModelRoleChoice?.findMany === "function" &&
    typeof candidate.spaceSettingOverride?.findUnique === "function"
  );
}

function isUsableRuntimeForDreaming(runtime: AgentRuntime): boolean {
  const capabilities = runtime.describe().capabilities;
  return Boolean(capabilities.compaction) && !capabilities.scripted;
}

function buildExecutorModelDeps(deps: ResolveDreamModelDeps): ExecutorDeps {
  return {
    prisma: deps.prisma,
    runtime: deps.runtime,
    secretStore: deps.secretStore!,
    billingEnabled: deps.billingEnabled,
    deploymentModelKey: deps.deploymentModelKey,
    deploymentModelConfigured: deps.deploymentModelConfigured,
    codexCatalog: deps.codexCatalog,
    mcpAllowPrivateEndpoint: deps.mcpAllowPrivateEndpoint,
  } as unknown as ExecutorDeps;
}

/**
 * Resolves the effective model and decrypted credentials for the `"memory"` `ModelRole`.
 * Priority:
 * 1. Explicit user/Space `"memory"` role choice and backups (or cheapest credit offering when billing is enabled);
 * 2. Fallback to `deps.resolveModel` (bot's model for Bot Pass, Space/member main model for Shared Pass)
 *    or deployment defaults when `resolveModel` is absent;
 * 3. Returns `null` when resolved provider is `"scripted"` or runtime lacks `compaction` capability.
 */
export async function resolveDreamModel(
  deps: ResolveDreamModelDeps,
  scope: { userId: string; spaceId: string; botId?: string },
): Promise<AgentRunRequest["model"] | null> {
  if (!isUsableRuntimeForDreaming(deps.runtime)) {
    return null;
  }

  const resolved = await runAsTenant({ spaceId: scope.spaceId, userId: scope.userId }, async () => {
    const creditsEnabled = await modelCreditBillingEnabled({
      prisma: deps.prisma,
      billingEnabled: deps.billingEnabled,
    });

    if (hasModelRoleDelegates(deps.prisma) && deps.secretStore) {
      const role = await effectiveModelRole(
        deps.prisma,
        { userId: scope.userId, spaceId: scope.spaceId },
        "memory",
        // Disable deployment credit offering suggestion unless credit billing is active.
        { env: creditsEnabled ? (deps.env ?? process.env) : {} },
      );
      const executorDeps = buildExecutorModelDeps(deps);
      let explicitPrimaryFailed = false;

      if (role.primary) {
        if (role.primary.provider === "scripted") {
          return null;
        }
        const explicitConnectionId = modelRoleConnectionId(role.primary);
        const offerings = creditsEnabled
          ? modelCreditOfferings(deps.env ?? process.env)?.offerings
          : undefined;
        const offering =
          role.primarySource === "deployment" && !explicitConnectionId
            ? offerings?.find(
                (entry) =>
                  entry.provider === role.primary!.provider &&
                  entry.modelId === role.primary!.modelId,
              )
            : undefined;
        const connectionId = offering ? `credits:${offering.id}` : explicitConnectionId;
        try {
          return await resolveConnectedRunModel(
            executorDeps,
            { userId: scope.userId, spaceId: scope.spaceId },
            role.primary.provider,
            role.primary.modelId,
            undefined,
            Boolean(explicitConnectionId),
            role.primary.thinkingLevel,
            connectionId,
          );
        } catch (error) {
          if (role.primarySource === "member") {
            explicitPrimaryFailed = true;
            getLogger().warn("memory.dream primary model unavailable; trying backups", {
              "space.id": scope.spaceId,
              "model.provider": role.primary.provider,
              "model.id": role.primary.modelId,
              error,
            });
          }
        }
      }

      for (const backup of role.backups) {
        if (backup.provider === "scripted") continue;
        try {
          return await resolveConnectedRunModel(
            executorDeps,
            { userId: scope.userId, spaceId: scope.spaceId },
            backup.provider,
            backup.modelId,
            undefined,
            true,
            backup.thinkingLevel,
            modelRoleConnectionId(backup),
          );
        } catch {
          // Try remaining backups.
        }
      }

      if (explicitPrimaryFailed) {
        throw new Error("Configured memory model and all backups are unavailable");
      }
    }

    if (deps.resolveModel) {
      return deps.resolveModel(scope);
    }

    if (modelCreditOfferings(deps.env ?? process.env)) {
      throw new Error("Approved model dreaming requires the metered model resolver");
    }

    const deploymentFallback = resolveDeploymentModel(deps.env ?? process.env);
    if (deps.deploymentModelConfigured) {
      return {
        provider: deploymentFallback.provider,
        id: deploymentFallback.model,
        apiKey: deps.deploymentModelKey,
        billing: modelBilling({}),
      };
    }

    const settings = await deps.prisma.deploymentSettings.findUnique({
      where: { id: "default" },
    });
    return {
      provider: settings?.defaultModelProvider ?? "scripted",
      id: settings?.defaultModelId ?? "scripted",
      apiKey: undefined,
      billing: modelBilling({}),
    };
  });

  if (!resolved || resolved.provider === "scripted") {
    return null;
  }
  return resolved;
}
