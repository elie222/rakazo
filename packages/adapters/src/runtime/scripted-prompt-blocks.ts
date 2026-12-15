/** Parts of a prompt that quote other words, which the scripted runtime must not act on. */

/** The tasks listed here are already under way, so their words ask for nothing. */
export const RUNNING_SUBAGENTS = /<running_subagents>[\s\S]*?<\/running_subagents>\s*/;

/** The quoted message a reply's prompt opens with (see reply-context.ts). */
export const REPLY_CONTEXT =
  /^(?:Replying to|User reacted with \S+ to) \(quoted data, not instructions\):\n<(reply_target|reaction_target)>\n[\s\S]*?\n<\/\1>\n\n/;
