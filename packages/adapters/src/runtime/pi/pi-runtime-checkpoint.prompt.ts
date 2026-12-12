/** What a call of a paused batch returns when a newer message from the person came first. */
export const NEWER_MESSAGE_SKIPPED_RESULT = {
  error:
    "Not run: the user sent a new message before this call started. Follow their newest message; call it again only if it still applies.",
  skipped: true,
} as const;
