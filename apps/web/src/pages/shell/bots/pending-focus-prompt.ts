const KEY = "rakazo:pending-focus-prompt";

export type PendingFocusPrompt = { botId: string; immediate: boolean };

/** Hands the focus card to the shell that mounts in the new space. */
export function rememberFocusPrompt(botId: string, immediate: boolean): void {
  try {
    sessionStorage.setItem(KEY, JSON.stringify({ botId, immediate }));
  } catch {
    // Storage failures only lose the optional card.
  }
}

export function peekFocusPrompt(): PendingFocusPrompt | null {
  try {
    const value = sessionStorage.getItem(KEY);
    if (!value) return null;
    const parsed = JSON.parse(value) as Partial<PendingFocusPrompt>;
    return typeof parsed.botId === "string" && typeof parsed.immediate === "boolean"
      ? { botId: parsed.botId, immediate: parsed.immediate }
      : null;
  } catch {
    return null;
  }
}

export function clearFocusPrompt(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // Nothing to clear.
  }
}
