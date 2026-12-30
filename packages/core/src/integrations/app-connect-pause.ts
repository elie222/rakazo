export const APP_CONNECT_BUNDLE_TOOLS: ReadonlySet<string> = new Set([
  "COMPOSIO_MULTI_EXECUTE_TOOL",
]);

/**
 * Decide whether a connector auth failure should pause the run on an `app_connect` card
 * and replay the rejected call after reconnection.
 *
 * Only pauses for single calls rejected before execution, at most once per app per run,
 * so multi-execute bundles never re-run tools that already completed.
 */
export function shouldPauseForAppAuthFailure(input: {
  appKey: string;
  toolName: string;
  rejectedBeforeExecution: boolean;
  cardedAppKeys: ReadonlySet<string>;
}): boolean {
  if (!input.rejectedBeforeExecution) return false;
  if (APP_CONNECT_BUNDLE_TOOLS.has(input.toolName)) return false;
  const normalized = input.appKey.trim().toLowerCase();
  if (!normalized) return false;
  return !input.cardedAppKeys.has(normalized);
}

/**
 * When a user replies with text while an `app_connect` card is pending:
 * resume the paused run if the app was connected elsewhere, otherwise retire the wait.
 */
export function resolveReplyDuringPendingAppConnect(input: {
  appConnected: boolean;
}): "resume" | "retire" {
  return input.appConnected ? "resume" : "retire";
}
