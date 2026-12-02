/**
 * What a reply made only of quotes asks of the bot: the person's comments on the quotes are their
 * words. The quotes themselves reach the bot as quoted data in the reply note.
 */
export function quotesOnlyTurnText(comments: ReadonlyArray<string | null | undefined>): string {
  const own = comments.filter((comment): comment is string => Boolean(comment?.trim()));
  return own.length ? own.join("\n\n") : "See the quoted passages.";
}
