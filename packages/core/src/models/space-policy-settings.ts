import type { SpacePolicy, SpacePolicySaveInput, SpacePolicyView } from "@rakazo/contracts";
import type { CatalogModelRef } from "./model-providers.js";
import { chatModelChoices, connectedModelChoices, modelOptionKey } from "./model-providers.js";

/**
 * The models a Space's owner can run every bot on: those the deployment serves for any member, so
 * no member's run needs a connection of their own. Locking starts on the owner's default if listed.
 */
export function spaceModelChoices(
  catalog: readonly CatalogModelRef[],
  lockedKey: string,
  preferred: { provider?: string | null; modelId?: string | null } | undefined,
) {
  const choices = chatModelChoices(connectedModelChoices([], catalog), lockedKey);
  const preferredKey =
    preferred?.provider && preferred.modelId
      ? modelOptionKey(preferred.provider, preferred.modelId)
      : null;
  const first = choices.find((choice) => choice.key === preferredKey) ?? choices[0];
  return {
    choices,
    first:
      first?.provider && first.modelId
        ? { provider: first.provider, modelId: first.modelId }
        : null,
  };
}

/**
 * What a Space's Policies settings show its owner, or null while they stay hidden: until someone
 * else belongs to the Space or a limit is set. Each change returns the whole policy to save.
 */
export function spacePolicySettings(
  view: SpacePolicyView | null | undefined,
  memberCount: number,
  catalog: readonly CatalogModelRef[],
  preferred: { provider?: string | null; modelId?: string | null } | undefined,
) {
  if (!view?.canEdit) return null;
  const sharePages = view.sharePagesWithSpace;
  const policy: SpacePolicy = {
    model: view.model,
    membersCreateBots: view.membersCreateBots,
    sharePagesWithSpace: sharePages ?? false,
    allowedTools: view.allowedTools,
  };
  if (
    !policy.model &&
    policy.membersCreateBots &&
    !policy.sharePagesWithSpace &&
    !policy.allowedTools &&
    memberCount < 2
  )
    return null;
  // Omit sharePagesWithSpace when an older server did not report it so unrelated saves keep it.
  const base: SpacePolicySaveInput =
    sharePages === undefined
      ? {
          model: view.model,
          membersCreateBots: view.membersCreateBots,
          allowedTools: view.allowedTools,
        }
      : policy;
  const modelKey = policy.model ? modelOptionKey(policy.model.provider, policy.model.modelId) : "";
  const { choices, first } = spaceModelChoices(catalog, modelKey, preferred);
  const allowed = policy.allowedTools ?? [];
  const tools = view.tools ?? [];
  return {
    policy,
    showSharePages: sharePages !== undefined && (memberCount >= 2 || sharePages),
    modelKey,
    modelChoices: choices,
    firstModel: first,
    tools,
    toolAllowed: (key: string) => allowed.includes(key),
    change: (patch: Partial<SpacePolicy>): SpacePolicySaveInput => ({ ...base, ...patch }),
    // Limiting starts from what is connected now, so nothing in use stops at once.
    limitTools: (on: boolean): SpacePolicySaveInput => ({
      ...base,
      allowedTools: on ? tools.map((tool) => tool.key) : null,
    }),
    allowTool: (key: string, on: boolean): SpacePolicySaveInput => ({
      ...base,
      allowedTools: on
        ? allowed.includes(key)
          ? allowed
          : [...allowed, key]
        : allowed.filter((other) => other !== key),
    }),
  };
}
