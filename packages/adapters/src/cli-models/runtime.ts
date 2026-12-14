import type { AgentRuntime } from "@autobots/adapter-kit";
import type { PrismaClient } from "@autobots/db";
import type { RunRuntimeEnv } from "../runs/assembly/run-runtime.js";
import { personalCliAccessCheck } from "./personal-access.js";
import { personalCliRuntime } from "./personal-cli-runtime.js";

export function cliModelRuntime(
  env: Pick<RunRuntimeEnv, "defaultProvider" | "defaultModel" | "deploymentModelConfigured">,
  runtime: AgentRuntime,
  deps: { prisma: PrismaClient },
): AgentRuntime {
  if (!env.deploymentModelConfigured) return runtime;
  const throughCli = personalCliRuntime(
    env.defaultProvider,
    env.defaultModel,
    personalCliAccessCheck(deps),
  );
  return throughCli ? throughCli(runtime) : runtime;
}
