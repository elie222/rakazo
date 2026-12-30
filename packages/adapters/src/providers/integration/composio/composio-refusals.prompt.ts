export type AccessRefusal = "signed_out" | "api_disabled" | "missing_permission" | "rate_limited";

/** What the model is told fixes each refusal, appended to the tool error it reads. */
export const ACCESS_RECOVERY: Record<AccessRefusal, string> = {
  signed_out:
    "The account's sign-in expired or was revoked; reconnect it. If a Google connection keeps expiring about a week after connecting, its OAuth app is in testing mode and must be published.",
  api_disabled:
    "This API is turned off in the Google Cloud project the connection uses; turn it on there. Reconnecting will not help.",
  missing_permission:
    "The connection was not granted this permission; reconnect and allow the requested access.",
  rate_limited:
    "The provider is limiting requests; try again in a few minutes. Reconnecting will not help.",
};

export const CALENDAR_READ_ONLY_DETAIL =
  "This calendar is read-only for the account; choose one it can edit.";
