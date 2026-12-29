import type { AgentRuntime } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import {
  CLAUDE_CODE_PROVIDER_ID,
  registerClaudeCodeProvider,
} from "../providers/cli-model/claude-code/provider.js";
import type { RunRuntimeEnv } from "../runs/assembly/run-runtime.js";
import { acpAgentRuntime } from "../runtime/acp/acp-runtime.js";
import { createRuntimeModels } from "../runtime/pi/pi-runtime-models.js";
import { withRuntimeModels } from "../runtime/pi/pi-runtime-scope.js";
import { connectableAgentClis } from "./agent-clis.js";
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
      if (descriptor.id === wrappedDeploymentProvider) continue;
      wrapped = acpAgentRuntime(wrapped, descriptor, {
        accessCheck: async () => {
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
