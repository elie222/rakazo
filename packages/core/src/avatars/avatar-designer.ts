import type { Bot } from "@rakazo/contracts";
import { chatThreadKey, composerDraftKey } from "../composer/composer-draft-key.js";
import { newClientId } from "../primitives/client-id.js";

// A picker can close before the response arrives. Share the ID across taps, never credentials or promises.
const intents = new Map<string, { requestId: string; draftSaved?: boolean }>();

export async function avatarDesignerRequest(
  scope: readonly unknown[],
  text: string,
  create: (input: { requestId: string }) => Promise<Bot>,
  write: (threadKey: string, text: string) => boolean,
) {
  const key = JSON.stringify(scope);
  const intent = intents.get(key) ?? { requestId: newClientId() };
  intents.set(key, intent);
  const bot = await create({ requestId: intent.requestId });
  // A second response for the same intent must not overwrite edits made after the first.
  if (intent.draftSaved === undefined) {
    const thread = chatThreadKey(composerDraftKey({ botId: bot.id }), bot.threadId);
    intent.draftSaved = write(thread, text);
    intents.delete(key);
  }
  return { bot, draftSaved: intent.draftSaved };
}
