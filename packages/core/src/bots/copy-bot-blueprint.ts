export type BotBlueprintMemory = {
  title: string;
  content: string;
};

export type BotBlueprintSkill = {
  name: string;
  description: string;
  body: string;
};

export type BotCopySource = {
  name: string;
  description?: string | null;
  instructions?: string | null;
  color?: string | null;
  avatarSet?: string | null;
  modelProvider?: string | null;
  modelId?: string | null;
  thinkingLevel?: string | null;
  memory?: readonly BotBlueprintMemory[];
  skills?: readonly BotBlueprintSkill[];
};

export type BotCopyBlueprint = {
  name: string;
  description: string;
  instructions: string;
  color?: string;
  avatarSet?: string;
  modelProvider?: string;
  modelId?: string;
  thinkingLevel?: string;
  memory: BotBlueprintMemory[];
  skills: BotBlueprintSkill[];
};

/**
 * Build a portable, credential-free blueprint for copying a bot into another Space.
 * Explicitly picks only non-secret settings, memory documents, and skills so tokens,
 * OAuth grants, vault secrets, and MCP credentials never cross Space boundaries.
 */
export function buildBotCopyBlueprint(
  source: BotCopySource,
  options?: { name?: string; includeMemory?: boolean; includeSkills?: boolean },
): BotCopyBlueprint {
  const name = (options?.name ?? source.name).trim() || source.name;
  const includeMemory = options?.includeMemory ?? true;
  const includeSkills = options?.includeSkills ?? true;
  return {
    name,
    description: source.description ?? "",
    instructions: source.instructions ?? "",
    ...(source.color ? { color: source.color } : {}),
    ...(source.avatarSet ? { avatarSet: source.avatarSet } : {}),
    ...(source.modelProvider ? { modelProvider: source.modelProvider } : {}),
    ...(source.modelId ? { modelId: source.modelId } : {}),
    ...(source.thinkingLevel ? { thinkingLevel: source.thinkingLevel } : {}),
    memory: includeMemory
      ? (source.memory ?? []).map((doc) => ({ title: doc.title, content: doc.content }))
      : [],
    skills: includeSkills
      ? (source.skills ?? []).map((skill) => ({
          name: skill.name,
          description: skill.description,
          body: skill.body,
        }))
      : [],
  };
}
