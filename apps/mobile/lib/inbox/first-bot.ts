import { isRetryableError } from "@autobots/core";

/** Each Space's answer this launch, so an empty inbox asks once and a reload joins the asking. */
const asked = new Map<string, Promise<string | null>>();

/**
 * Asks once per session, server and Space, again after a failure that may pass. Resolves to the bot
 * the server made or found, or null when it made none or refused (a server that predates it); the
 * inbox then stays as it is.
 */
export function askFirstBot(
  key: string,
  request: () => Promise<{ botId: string | null }>,
): Promise<string | null> {
  const known = asked.get(key);
  if (known) return known;
  const answer = request().then(
    (result) => result.botId,
    (error: unknown) => {
      if (isRetryableError(error)) asked.delete(key);
      return null;
    },
  );
  asked.set(key, answer);
  return answer;
}

/** Tests only. */
export function forgetFirstBotRequests() {
  asked.clear();
}
