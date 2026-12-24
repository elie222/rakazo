import { i18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";

/** What a room set to every message depends on, for a chat app that holds messages back. */
export function roomListeningNote(provider: string, listening: boolean): string | undefined {
  return provider === "teams" && listening
    ? i18n._(
        msg`Teams only sends messages that mention the bot, unless a team or chat owner lets the app read all messages.`,
      )
    : undefined;
}
