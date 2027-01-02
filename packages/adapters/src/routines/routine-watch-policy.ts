import type { DeploymentPolicy } from "@rakazo/adapter-kit";
import type { RoutineWatch } from "@rakazo/contracts";
import { normalizedHttpUrl } from "@rakazo/core/egress";
import {
  DEPLOYMENT_POLICY_FAILED,
  deploymentPolicyRefusal,
} from "../approvals/deployment-policy.js";
import { RoutineWatchError, RoutineWatchToolFailure } from "./routine-watch-errors.js";

export type WatchPolicyDeps = {
  /** Rules this deployment adds; a check runs outside a run, so it asks them itself. */
  deploymentPolicy?: DeploymentPolicy;
};

type WatchOwner = { userId: string; spaceId: string; botId: string };

/** A check has no run to gate it, so the deployment's policy sees it as the call it stands for. */
export async function requirePolicyAllows(
  deps: WatchPolicyDeps,
  { userId, spaceId, botId }: WatchOwner,
  tool: string,
  args: Record<string, unknown>,
  actions: readonly string[] = [tool],
): Promise<void> {
  const refusal = await deploymentPolicyRefusal(deps.deploymentPolicy, {
    userId,
    spaceId,
    botId,
    tool,
    actions,
    args,
  });
  // A policy that cannot answer now may answer at the next check, so one failure does not pause.
  if (refusal === DEPLOYMENT_POLICY_FAILED)
    throw new RoutineWatchToolFailure("This deployment's policy could not be checked.");
  if (refusal) throw new RoutineWatchError(refusal);
}

/** Commands and pages are known up front; an app tool is checked once it is resolved. */
export async function requirePolicyAllowsWatch(
  deps: WatchPolicyDeps,
  owner: WatchOwner,
  watch: RoutineWatch,
): Promise<void> {
  if (watch.kind === "command")
    await requirePolicyAllows(deps, owner, "shell", { command: watch.command ?? "" });
  if (watch.kind === "http" || watch.kind === "restock")
    await requirePolicyAllows(deps, owner, "web_fetch", {
      // Spelled as a run's own web_fetch has it, so a rule on a site matches both.
      url: normalizedHttpUrl(watch.url) ?? watch.url,
    });
}
