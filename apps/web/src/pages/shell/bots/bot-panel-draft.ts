import type { Bot, BotAvatarSet, ComputerMode } from "@rakazo/contracts";
import { resolveBotAvatarSet } from "@rakazo/contracts";
import { modelOptionKey } from "@rakazo/core";

/** Every field the panel edits, and the value type it holds for each. */
export type BotFieldValues = {
  name: string;
  description: string;
  color: string;
  avatarSet: BotAvatarSet;
  notifyOnFinish: boolean;
  modelKey: string;
  thinkingLevel: string;
  computerMode: ComputerMode;
  autoSpeak: boolean;
  voiceId: string;
};

export type DraftField = keyof BotFieldValues;

/** Every field, in the order the draft and the baseline hold them. */
export const draftFields: DraftField[] = [
  "name",
  "description",
  "color",
  "avatarSet",
  "notifyOnFinish",
  "modelKey",
  "thinkingLevel",
  "computerMode",
  "autoSpeak",
  "voiceId",
];

/**
 * A field's draft value with the edit generation it came from, so a settled save can tell whether
 * the field was edited again after the save submitted.
 */
export type BotDraft = { [K in DraftField]: { value: BotFieldValues[K]; rev: number } };

/** The values a bot copy confirms for every field, in the shapes the panel holds them. */
export function botFieldValues(bot: Bot): BotFieldValues {
  return {
    name: bot.name,
    description: bot.description ?? "",
    color: bot.color,
    avatarSet: resolveBotAvatarSet(bot.avatarSet),
    notifyOnFinish: bot.notifyOnFinish ?? true,
    modelKey:
      bot.modelProvider && bot.modelId ? modelOptionKey(bot.modelProvider, bot.modelId) : "",
    thinkingLevel: bot.thinkingLevel ?? "",
    computerMode: bot.computerMode,
    autoSpeak: bot.autoSpeak,
    voiceId: bot.voiceId ?? "",
  };
}

export function botDraft(values: BotFieldValues): BotDraft {
  return Object.fromEntries(
    draftFields.map((field) => [field, { value: values[field], rev: 0 }]),
  ) as BotDraft;
}

/** The revision each field starts on: nothing edited, and nothing confirmed past it. */
export function zeroRevisions(): Record<DraftField, number> {
  return Object.fromEntries(draftFields.map((field) => [field, 0])) as Record<DraftField, number>;
}

/** The fields that save together as soon as one changes, and revert together on a refusal. */
export const advancedFields: DraftField[] = [
  "modelKey",
  "thinkingLevel",
  "computerMode",
  "autoSpeak",
  "voiceId",
];

/**
 * Whether a bot copy was saved later than the one the panel shows. Only `settingsUpdatedAt` moves
 * with a settings save: `updatedAt` stays on the chat's newest message. A copy that has it is newer
 * than one an older build cached, which has no settings time to compare with. Once a versioned copy
 * is shown, an unversioned reply (an older server behind a rolling deploy) is never newer: its
 * settings may predate the versioned save, and its `updatedAt` only says a message arrived.
 */
export function savedAfter(bot: Bot, shown: Bot): boolean {
  if (bot.settingsUpdatedAt === undefined)
    return shown.settingsUpdatedAt === undefined && bot.updatedAt > shown.updatedAt;
  if (shown.settingsUpdatedAt === undefined) return true;
  return bot.settingsUpdatedAt > shown.settingsUpdatedAt;
}

export function sameStringList(left: readonly string[], right: readonly string[]) {
  return left.length === right.length && left.every((entry, index) => entry === right[index]);
}

/** Puts one sent value where its field lives; a union key hides the pair from TypeScript. */
export function settleSent<K extends DraftField>(
  target: BotFieldValues,
  field: K,
  value: BotFieldValues[DraftField] | undefined,
) {
  if (value !== undefined) target[field] = value as BotFieldValues[K];
}
