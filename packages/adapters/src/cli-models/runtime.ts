import type { AgentRunRequest, AgentRuntime } from "@rakazo/adapter-kit";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { runAsTenant } from "@rakazo/db";
import { modelCreditBillingEnabled } from "../model-credits/billing-enabled.js";
import type { RunRuntimeEnv } from "../runs/assembly/run-runtime.js";
import { acpAgentRuntime } from "../runtime/acp/acp-runtime.js";
import { connectableAgentClis } from "./agent-clis.js";
import { ownerCliHome, watchOwnerProfile } from "./owner-cli-profile.js";
import { ownerCliRun } from "./owner-cli-run.js";
import { personalCliAccessCheck } from "./personal-access.js";
import type { PersonalCliHostCheck } from "./personal-cli-connections.js";
import { isPersonalCliHostEligible, personalCliHostRefusal } from "./personal-cli-connections.js";
import { personalCliRuntime } from "./personal-cli-runtime.js";

export function cliModelRuntime(
  env: Pick<RunRuntimeEnv, "defaultProvider" | "defaultModel" | "deploymentModelConfigured">,
  runtime: AgentRuntime,
  deps: { prisma: PrismaClient; billingEnabled?: boolean; hostEligible?: PersonalCliHostCheck },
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
    for (const descriptor of connectableAgentClis()) {
      if (descriptor.id === wrappedDeploymentProvider && !descriptor.forOwnerHome) continue;
      const ownerAgent = async (request: AgentRunRequest, controller: AbortController) => {
        const model = request.model;
        const root = process.env.RAKAZO_CLI_PROFILE_ROOT;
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
        const checkOwner = async () => {
          const credential = await deps.prisma.userModelCredential.findFirst({
            where: {
              id: model.connectionId,
              userId: profile.ownerId,
              provider: descriptor.id,
              secretId: profile.secretId,
              user: { deactivatedAt: null },
            },
            select: { id: true },
          });
          return credential && (await ownerCliRun(deps.prisma, request, profile.ownerId));
        };
        const resource = request.auxiliaryResource;
        const allowed =
          resource?.kind === "compaction" || resource?.kind === "speechSummary"
            ? resource.requesterId === profile.ownerId &&
              (await runAsTenant(
                { userId: resource.requesterId, spaceId: resource.spaceId },
                checkOwner,
              ))
            : await checkOwner();
        if (!allowed) throw new ClientError("FORBIDDEN", "Connect your CLI account again.");
        const home = await ownerCliHome(
          root,
          descriptor.id,
          profile.ownerId,
          profile.profileId,
          false,
        );
        watchOwnerProfile(home, controller);
        // The runtime marks this request authorized and checks the signal before launch.
        return descriptor.forOwnerHome(home);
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
