import type { AnalyticsBotSetting, UpdateBotInput } from "@rakazo/contracts";

type Field = Exclude<keyof UpdateBotInput, "botId">;

// Pinning and sections are sidebar organization, not settings.
const SETTINGS: Partial<Record<Field, AnalyticsBotSetting>> = {
  name: "name",
  description: "description",
  instructions: "instructions",
  color: "avatar",
  avatarSet: "avatar",
  notifyOnFinish: "notifications",
  memoryScope: "memory",
  voiceId: "voice",
  autoSpeak: "auto_speak",
  modelProvider: "model",
  modelId: "model",
  thinkingLevel: "thinking",
  fallbackModel: "model",
  teamChatAmbientEnabled: "team_chat",
  teamChatRules: "team_chat",
  crossSpaceCommunication: "cross_space",
  dailyCheckIns: "daily_check_ins",
  fleetManagement: "fleet_management",
  replyMode: "reply_mode",
  disabledBuiltinTools: "tools",
};

/** Settings an update actually changes; clients resend unchanged fields with every save. */
export function changedBotSettings(
  existing: Partial<Record<Field, unknown>>,
  input: UpdateBotInput,
): AnalyticsBotSetting[] {
  const changed = new Set<AnalyticsBotSetting>();
  for (const [field, setting] of Object.entries(SETTINGS) as [Field, AnalyticsBotSetting][]) {
    const next = input[field];
    if (next === undefined) continue;
    if (JSON.stringify(next) !== JSON.stringify(existing[field])) changed.add(setting);
  }
  return [...changed];
}

/** Count explicit choices only, after the write and without identifying either bot. */
export function proactiveSettingsChange(
  before: { primaryForUserId?: string | null; proactiveEnabled?: boolean },
  after: { isPrimary?: boolean; proactiveEnabled?: boolean },
  userId: string,
  input: UpdateBotInput,
) {
  if (input.isPrimary === undefined && input.proactiveEnabled === undefined) return;
  const primary = after.isPrimary === true;
  const enabled = after.proactiveEnabled === true;
  if (
    primary === (before.primaryForUserId === userId) &&
    enabled === Boolean(before.proactiveEnabled)
  )
    return;
  return { name: "proactive_settings_changed", primary, enabled } as const;
}
