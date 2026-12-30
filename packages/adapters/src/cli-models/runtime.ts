import { hash } from "node:crypto";
import type {
  AgentRunRequest,
  AgentRuntime,
  RealtimeFanout,
  SecretStore,
} from "@rakazo/adapter-kit";
import { ClientError } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  isOwnerRole,
  lockBotMember,
  lockRows,
  runAsSystemInTransaction,
  runAsTenant,
  visibleBotWhere,
} from "@rakazo/db";
import { modelCreditBillingEnabled } from "../model-credits/billing-enabled.js";
import { readModelCredential } from "../models/model-credential-read.js";
import { parseModelSecret } from "../models/model-secret.js";
import {
  CLAUDE_CODE_PROVIDER_ID,
  registerClaudeCodeProvider,
} from "../providers/cli-model/claude-code/provider.js";
import type { RunRuntimeEnv } from "../runs/assembly/run-runtime.js";
import { acpAgentRuntime } from "../runtime/acp/acp-runtime.js";
import { createRuntimeModels } from "../runtime/pi/pi-runtime-models.js";
import { withRuntimeModels } from "../runtime/pi/pi-runtime-scope.js";
import { connectableAgentClis } from "./agent-clis.js";
import {
  existingOwnerCliHome,
  ownerCliProfileRoot,
  watchOwnerProfile,
} from "./owner-cli-profile.js";
import { ownerCliRun } from "./owner-cli-run.js";
import { personalCliAccessCheck } from "./personal-access.js";
import type { PersonalCliHostCheck } from "./personal-cli-connections.js";
import {
  connectablePersonalCli,
  isPersonalCliHostEligible,
  personalCliHostRefusal,
} from "./personal-cli-connections.js";
import { personalCliRuntime } from "./personal-cli-runtime.js";

export function cliModelRuntime(
  env: Pick<RunRuntimeEnv, "defaultProvider" | "defaultModel" | "deploymentModelConfigured">,
  runtime: AgentRuntime,
  deps: {
    prisma: PrismaClient;
    secretStore?: Pick<SecretStore, "load">;
    billingEnabled?: boolean;
    hostEligible?: PersonalCliHostCheck;
    realtime?: RealtimeFanout;
  },
): AgentRuntime {
  const accessCheck = personalCliAccessCheck(deps);
  const hostEligible = deps.hostEligible ?? isPersonalCliHostEligible;
  let wrapped = runtime;
  let wrappedDeploymentProvider: string | undefined;
  if (env.deploymentModelConfigured) {
    const throughCli = personalCliRuntime(env.defaultProvider, env.defaultModel, accessCheck);
    if (throughCli) {
      wrapped = throughCli(wrapped);
      wrappedDeploymentProvider = env.defaultProvider;
    }
  }
  if (!deps.billingEnabled && typeof deps.prisma.user?.count === "function") {
    const claudeCode = connectablePersonalCli(CLAUDE_CODE_PROVIDER_ID);
    if (claudeCode && wrappedDeploymentProvider !== CLAUDE_CODE_PROVIDER_ID) {
      const models = registerClaudeCodeProvider(createRuntimeModels(), {
        accessCheck: async () => {
          if (!hostEligible()) {
            return personalCliHostRefusal(claudeCode.descriptor);
          }
          return accessCheck();
        },
      });
      wrapped = withRuntimeModels(wrapped, models);
    }
    for (const descriptor of connectableAgentClis()) {
      if (descriptor.id === wrappedDeploymentProvider && !descriptor.forOwnerHome) continue;
      const ownerAgent = async (request: AgentRunRequest, controller: AbortController) => {
        const model = request.model;
        const root = ownerCliProfileRoot();
        const profile = model.cliProfile;
        if (
          !root ||
          !profile ||
          !model.connectionId ||
          !descriptor.forOwnerHome ||
          (await modelCreditBillingEnabled(deps))
        ) {
          throw new ClientError("FORBIDDEN", "Your personal CLI connection is unavailable.");
        }
        const currentCredential = () =>
          deps.prisma.userModelCredential.findFirst({
            where: {
              id: model.connectionId,
              userId: profile.ownerId,
              provider: descriptor.id,
              secretId: profile.secretId,
              user: { deactivatedAt: null },
            },
            select: { id: true },
          });

        const resource = request.auxiliaryResource;
        const auxiliary = resource && "requesterId" in resource ? resource : null;
        if (auxiliary && auxiliary.requesterId !== profile.ownerId)
          throw new ClientError("FORBIDDEN", "Connect your CLI account again.");
        const asOwner = <T>(fn: () => Promise<T>) =>
          auxiliary
            ? runAsTenant({ userId: profile.ownerId, spaceId: auxiliary.spaceId }, fn)
            : fn();
        let routine: (Prisma.RoutineWhereInput & { id: string }) | undefined;
        const allowed = await asOwner(
          async () =>
            (await currentCredential()) &&
            ownerCliRun(deps.prisma, request, profile.ownerId, (where) => {
              routine = where;
            }),
        );
        if (!allowed) throw new ClientError("FORBIDDEN", "Connect your CLI account again.");
        const mounted = await existingOwnerCliHome(
          root,
          descriptor.id,
          profile.ownerId,
          profile.profileId,
        );
        if (!mounted) throw new ClientError("FORBIDDEN", "Connect your CLI account again.");
        let agent: typeof descriptor;
        try {
          agent = descriptor.forOwnerHome(mounted.home);
          await watchOwnerProfile(
            mounted.home,
            controller,
            () => asOwner(async () => Boolean(await currentCredential())),
            { ownerId: profile.ownerId, realtime: deps.realtime },
          );
        } catch (error) {
          await mounted[Symbol.asyncDispose]();
          throw error;
        }
        return {
          descriptor: agent,
          profile: mounted,
          // Disconnect and replacement take an exclusive lock. Lock only for synchronous
          // dispatch, never while waiting for the CLI or model.
          start: <T>(open: () => T) =>
            asOwner(() =>
              deps.prisma.$transaction(async (tx) => {
                // Match bot settings writes: lock the bot before the credential.
                // Membership or archive state may change during CLI initialization.
                if (!resource) await lockRows(tx, { runs: request.runId }, { mode: "share" });
                const member = await lockBotMember(
                  tx,
                  request.botId,
                  profile.ownerId,
                  auxiliary?.spaceId,
                );
                // Read the access list after acquiring the bot lock so a concurrent
                // settings change that held the lock is visible to this query.
                const visible =
                  member &&
                  (await tx.bot.findFirst({
                    where: {
                      id: request.botId,
                      ...visibleBotWhere(profile.ownerId, isOwnerRole(member.role)),
                    },
                    select: { id: true },
                  }));
                if (!visible) throw new ClientError("FORBIDDEN", "Connect your CLI account again.");
                await lockRows(
                  tx,
                  {
                    user_model_credentials: model.connectionId,
                    secrets: profile.secretId,
                    routines: routine?.id,
                  },
                  { mode: "share" },
                );
                const [current] = await tx.$queryRaw<
                  Array<{ ciphertext: string }>
                >`SELECT s.ciphertext
                  FROM user_model_credentials c JOIN "user" u ON u.id = c."userId"
                  JOIN secrets s ON s.id = c."secretId" AND s."userId" = c."userId" AND s."spaceId" IS NULL
                  WHERE c.id = ${model.connectionId} AND c."userId" = ${profile.ownerId}
                    AND c.provider = ${descriptor.id} AND c."secretId" = ${profile.secretId}
                    AND u."deactivatedAt" IS NULL`;
                if (!current) throw new ClientError("FORBIDDEN", "Connect your CLI account again.");
                // Refresh rewrites the secret even when the selected model is still available.
                if (hash("sha256", current.ciphertext) !== profile.catalogVersion) {
                  if (!deps.secretStore)
                    throw new ClientError("FORBIDDEN", "Connect your CLI account again.");
                  const latest = parseModelSecret(
                    await readModelCredential(
                      deps.secretStore,
                      current.ciphertext,
                      profile.secretId,
                      "run",
                    ),
                  );
                  if (
                    latest.kind !== "cli" ||
                    latest.profileId !== profile.profileId ||
                    !latest.enabledModelIds?.includes(model.id)
                  )
                    throw new ClientError("FORBIDDEN", "Connect your CLI account again.");
                }
                if (routine) {
                  if (!(await tx.routine.findFirst({ where: routine, select: { id: true } })))
                    throw new ClientError("FORBIDDEN", "This run is no longer active.");
                }
                if (resource?.kind === "pageRevision") {
                  // Resolving a comment cancels pending drafts, even during CLI startup.
                  const [pending] = await runAsSystemInTransaction(
                    tx,
                    "lock the owner's pending page revision for CLI dispatch",
                    async () => {
                      await lockRows(
                        tx,
                        { page_revision_requests: resource.requestId },
                        { mode: "share" },
                      );
                      return tx.$queryRaw<Array<{ id: string }>>`SELECT r.id
                      FROM page_revision_requests r JOIN page_comments c ON c.id = r."commentId"
                      JOIN pages p ON p.id = c."pageId"
                      WHERE r.id = ${resource.requestId} AND r."requesterId" = ${profile.ownerId}
                        AND p."userId" = ${profile.ownerId} AND p."botId" = ${request.botId}
                        AND r.status = 'pending'`;
                    },
                  );
                  if (!pending)
                    throw new ClientError(
                      "FORBIDDEN",
                      "Your personal CLI connection is unavailable.",
                    );
                }
                if (!resource) {
                  // Stop or a new attempt can win before the local abort signal arrives.
                  const lease = request.runLease;
                  const [active] = lease
                    ? await tx.$queryRaw<
                        Array<{ leaseExpiresAt: Date | null }>
                      >`SELECT "leaseExpiresAt" FROM runs
                        WHERE id = ${request.runId} AND status = 'running'
                          AND "leaseOwner" = ${lease.owner} AND "leaseFence" = ${lease.fence}`
                    : [];
                  if (!active?.leaseExpiresAt || active.leaseExpiresAt.getTime() <= Date.now())
                    throw new ClientError("FORBIDDEN", "This run is no longer active.");
                }
                return open();
              }),
            ),
        };
      };
      wrapped = acpAgentRuntime(wrapped, descriptor, {
        ownerAgent,
        accessCheck: async () => {
          if (descriptor.id === wrappedDeploymentProvider) return accessCheck();
          if (!hostEligible()) {
            return personalCliHostRefusal(descriptor);
          }
          return accessCheck();
        },
      });
    }
  }
  return wrapped;
}
