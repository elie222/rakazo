import type { UpdateBotInput } from "@rakazo/contracts";
import { canonicalPiProviderId } from "@rakazo/contracts";

export type BotUpdateField = Exclude<keyof UpdateBotInput, "botId">;

/**
 * Who may send each field of a bot update. "anyone" in the space changes how a bot is shown and
 * where it sits, the profile `update_bot` lets one bot change on another; "manager" is what the bot
 * does. A "guard" only conditions the write. Every field is listed, so a new one has to choose.
 */
const FIELD_ACCESS: Record<BotUpdateField, "anyone" | "manager" | "guard"> = {
  name: "anyone",
  description: "anyone",
  color: "anyone",
  avatarSet: "anyone",
  followDefaultAvatarSet: "anyone",
  notifyOnFinish: "anyone",
  dailyCheckIns: "anyone",
  pinned: "anyone",
  sectionId: "anyone",
  instructions: "manager",
  memoryScope: "manager",
  voiceId: "manager",
  autoSpeak: "manager",
  modelProvider: "manager",
  modelId: "manager",
  modelCredentialId: "manager",
  thinkingLevel: "manager",
  teamChatAmbientEnabled: "manager",
  teamChatRules: "manager",
  crossSpaceCommunication: "manager",
  fleetManagement: "manager",
  replyMode: "manager",
  disabledBuiltinTools: "manager",
  expectedInstructions: "guard",
  selfUpdateInstructions: "guard",
  expectedColor: "guard",
  expectedAvatarSet: "guard",
  expectedDisabledBuiltinTools: "guard",
  expectedSettings: "guard",
};

type FieldValues = Partial<Record<BotUpdateField, unknown>>;

/** An unset value, a reordered list and a provider's older id all compare as unchanged. */
function comparable(field: BotUpdateField, value: unknown): string {
  if (field === "modelProvider" && typeof value === "string") return canonicalPiProviderId(value);
  return JSON.stringify(Array.isArray(value) ? [...value].sort() : (value ?? null));
}

/** Whether a save gives `field` a new value; clients resend unchanged fields with every save. */
export function botFieldChanged(
  existing: FieldValues,
  input: FieldValues,
  field: BotUpdateField,
): boolean {
  return (
    input[field] !== undefined &&
    comparable(field, input[field]) !== comparable(field, existing[field])
  );
}

/** Whether a save changes what the bot does, which only its creator or the space owner may. */
export function changesBotBehavior(existing: FieldValues, input: FieldValues): boolean {
  return (Object.keys(FIELD_ACCESS) as BotUpdateField[]).some(
    (field) => FIELD_ACCESS[field] === "manager" && botFieldChanged(existing, input, field),
  );
}
