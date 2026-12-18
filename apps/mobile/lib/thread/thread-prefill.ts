export function threadPrefillTarget({
  prefill,
  readOnly,
  botId,
  snapshot,
  showingSaved,
  loadFailed,
  shownThreadId,
}: {
  prefill: string | undefined;
  readOnly: boolean;
  botId: string | undefined;
  snapshot: { botId?: string | null } | null;
  showingSaved: boolean;
  loadFailed: boolean;
  shownThreadId: string | undefined;
}): string | undefined {
  if (!prefill || readOnly || !botId || snapshot?.botId !== botId) return undefined;
  return !showingSaved || loadFailed ? shownThreadId : undefined;
}
