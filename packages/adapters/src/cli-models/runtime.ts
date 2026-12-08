import type { AgentRuntime } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import type { RunRuntimeEnv } from "../runs/assembly/run-runtime.js";
import { acpAgentRuntime } from "../runtime/acp/acp-runtime.js";
import { connectableAgentClis } from "./agent-clis.js";
import { personalCliAccessCheck } from "./personal-access.js";
import { isPersonalCliHostEligible } from "./personal-cli-connections.js";
import { personalCliRuntime } from "./personal-cli-runtime.js";

export function cliModelRuntime(
  env: Pick<RunRuntimeEnv, "defaultProvider" | "defaultModel" | "deploymentModelConfigured">,
  runtime: AgentRuntime,
  deps: { prisma: PrismaClient; billingEnabled?: boolean },
): AgentRuntime {
  const accessCheck = personalCliAccessCheck(deps);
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
      if (descriptor.id === wrappedDeploymentProvider) continue;
      wrapped = acpAgentRuntime(wrapped, descriptor, {
        accessCheck: async () => {
          if (!isPersonalCliHostEligible(descriptor)) {
            return `${descriptor.label} is only available on a personal local install running directly on this computer.`;
          }
          return accessCheck();
        },
      });
    }
  }
  return wrapped;
}
