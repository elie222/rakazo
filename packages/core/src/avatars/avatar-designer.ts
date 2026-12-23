import type { Bot } from "@rakazo/contracts";
import { chatThreadKey, composerDraftKey } from "../composer/composer-draft-key.js";
import { newClientId } from "../primitives/client-id.js";

// A picker can close before the response arrives. Share the ID across taps, never credentials or promises.
const intents = new Map<string, { requestId: string; attempt: number; draftSaved?: boolean }>();

export async function avatarDesignerRequest(
  scope: readonly unknown[],
  text: string,
  create: (input: { requestId: string }) => Promise<Bot>,
  read: (threadKey: string) => string,
  write: (threadKey: string, text: string) => boolean,
) {
  const key = JSON.stringify(scope);
  const intent = intents.get(key) ?? { requestId: newClientId(), attempt: 0 };
  const attempt = ++intent.attempt;
  intents.set(key, intent);
  const bot = await create({ requestId: intent.requestId });
  // A second response for the same intent must not overwrite edits made after the first.
  if (intent.draftSaved === undefined) {
    const thread = chatThreadKey(composerDraftKey({ botId: bot.id }), bot.threadId);
    // The roster can expose the chat before creation returns. Preserve anything typed there.
    intent.draftSaved = read(thread).length > 0 || write(thread, text);
  }
  // Only the latest picker can finish the request. It may still need to retry a lost response.
  if (attempt === intent.attempt) intents.delete(key);
  return { bot, draftSaved: intent.draftSaved };
}
