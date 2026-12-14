import { i18n } from "@lingui/core";
import type { Bot } from "@rakazo/contracts";
import { chatThreadKey, composerDraftKey } from "@rakazo/core";
import { avatarSetRequest } from "./avatar-set-request.prompt.js";

// Persist before navigation so the new chat has its request even if settings closed.
export async function createAvatarDesignerDraft(
  create: () => Promise<Bot>,
  write: (threadKey: string, text: string) => boolean,
) {
  const text = i18n.locale ? i18n._(avatarSetRequest) : avatarSetRequest.message;
  const bot = await create();
  const key = chatThreadKey(composerDraftKey({ botId: bot.id }), bot.threadId);
  return { bot, unsavedText: write(key, text) === false ? text : undefined };
}
