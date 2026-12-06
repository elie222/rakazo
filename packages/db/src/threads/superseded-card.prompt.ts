/**
 * What a run is told about a card its person did not answer because they typed a new message
 * instead: not a dismissal or a denial, and the newer message says what to do next.
 */
export const SUPERSEDED_SECRET_PROMPT =
  "Not answered: the user sent a new message instead. Follow their newest message; ask again only if it still needs this.";

/** What request_secret returns once its card was closed by a newer message. */
export const SUPERSEDED_SECRET_RESULT = {
  ok: false,
  superseded: true,
  note: SUPERSEDED_SECRET_PROMPT,
} as const;

/** What a call waiting on approval returns once its card was closed by a newer message. */
export const SUPERSEDED_APPROVAL_RESULT = {
  error:
    "Not done: the user sent a new message instead of answering this approval request. Follow their newest message; don't retry this unless it asks for it.",
  superseded: true,
} as const;
