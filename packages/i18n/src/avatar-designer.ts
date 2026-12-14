import { i18n } from "@lingui/core";
import type { Bot } from "@rakazo/contracts";
import { chatThreadKey, composerDraftKey, newClientId } from "@rakazo/core";
import { avatarSetRequest } from "./avatar-set-request.prompt.js";

export function canCreateAvatarDesigner(generation?: {
  available: boolean;
  canCreateDesigner?: boolean;
}) {
  return generation?.available && generation.canCreateDesigner !== false;
}

// Keep the id through a lost response. Save before navigation even if settings closed.
export function avatarDesignerRequest() {
  let requestId = newClientId();
  return async (
    create: (input: { requestId: string }) => Promise<Bot>,
    write: (threadKey: string, text: string) => boolean,
  ) => {
    const text = i18n.locale ? i18n._(avatarSetRequest) : avatarSetRequest.message;
    const bot = await create({ requestId });
    const key = chatThreadKey(composerDraftKey({ botId: bot.id }), bot.threadId);
    const draftSaved = write(key, text);
    requestId = newClientId();
    return { bot, draftSaved };
  };
}
