import { i18n } from "@lingui/core";
import type { Bot } from "@rakazo/contracts";
import { chatThreadKey, composerDraftKey, newClientId } from "@rakazo/core";
import { avatarSetRequest } from "./avatar-set-request.prompt.js";

type Designer = { bot: Bot; draftSaved: boolean };

// The picker can close or change Spaces before a lost response is retried.
const requests = new Map<string, { requestId: string; pending?: Promise<Designer> }>();

export function avatarDesignerRequest(
  scope: readonly unknown[],
  create: (input: { requestId: string }) => Promise<Bot>,
  write: (threadKey: string, text: string) => boolean,
): Promise<Designer> {
  const key = JSON.stringify(scope);
  const request = requests.get(key) ?? { requestId: newClientId() };
  if (request.pending) return request.pending;
  requests.set(key, request);
  const text = i18n.locale ? i18n._(avatarSetRequest) : avatarSetRequest.message;
  request.pending = create({ requestId: request.requestId })
    .then((bot) => {
      const thread = chatThreadKey(composerDraftKey({ botId: bot.id }), bot.threadId);
      const draftSaved = write(thread, text);
      requests.delete(key);
      return { bot, draftSaved };
    })
    .finally(() => {
      request.pending = undefined;
    });
  return request.pending;
}
