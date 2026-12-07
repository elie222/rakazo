import type { Actor } from "@rakazo/contracts";
import { requireSpaceOwner } from "@rakazo/db";
import type { RouterDeps } from "../router.js";

/** Settings that change what a bot does or can reach, as opposed to how it looks or where it sits. */
const BEHAVIOR_SETTINGS = [
  "instructions",
  "modelProvider",
  "modelId",
  "modelCredentialId",
  "thinkingLevel",
  "memoryScope",
  "teamChatAmbientEnabled",
  "teamChatRules",
  "crossSpaceCommunication",
  "dailyCheckIns",
  "fleetManagement",
  "replyMode",
  "disabledBuiltinTools",
] as const;

type BehaviorSettings = Partial<Record<(typeof BEHAVIOR_SETTINGS)[number], unknown>>;

const comparable = (value: unknown) =>
  JSON.stringify(Array.isArray(value) ? [...value].sort() : (value ?? null));

/** Whether saving `input` changes a behavior setting; clients resend unchanged values with other edits. */
export function changesBotBehavior(existing: BehaviorSettings, input: BehaviorSettings): boolean {
  return BEHAVIOR_SETTINGS.some(
    (key) => input[key] !== undefined && comparable(input[key]) !== comparable(existing[key]),
  );
}

/** In a shared space, only the bot's creator or the space owner manages it. */
export async function requireBotManager(
  prisma: Pick<RouterDeps["prisma"], "spaceMember">,
  actor: Actor,
  bot: { userId: string },
): Promise<void> {
  if (bot.userId !== actor.userId) await requireSpaceOwner(prisma, actor);
}
