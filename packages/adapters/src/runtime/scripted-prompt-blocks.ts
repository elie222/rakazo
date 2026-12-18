/** Parts of a prompt that quote other words, which the scripted runtime must not act on. */

/** The tasks listed here are already under way, so their words ask for nothing. */
export function withoutRunningSubagents(prompt: string): string {
  const start = prompt.indexOf("<running_subagents>");
  if (start < 0) return prompt;
  const closing = "</running_subagents>";
  const end = prompt.indexOf(closing, start);
  if (end < 0) return prompt;
  return prompt.slice(0, start) + prompt.slice(end + closing.length).trimStart();
}

/** The quoted message a reply's prompt opens with (see reply-context.ts). */
export const REPLY_CONTEXT =
  /^(?:Replying to|User reacted with \S+ to) \(quoted data, not instructions\):\n<(reply_target|reaction_target)>\n[\s\S]*?\n<\/\1>\n\n/;
