const KEY = "rakazo:pending-focus-prompt";
const TTL_MS = 60_000;

export type PendingFocusPrompt = { botId: string; immediate: boolean };

/** Hands the focus card to the shell that mounts in the new space. */
export function rememberFocusPrompt(botId: string, immediate: boolean): void {
  try {
    sessionStorage.setItem(KEY, JSON.stringify({ botId, immediate, at: Date.now() }));
  } catch (error) {
    console.warn("Could not remember the new bot focus prompt", error);
  }
}

export function peekFocusPrompt(): PendingFocusPrompt | null {
  try {
    const value = sessionStorage.getItem(KEY);
    if (!value) return null;
    const parsed = JSON.parse(value) as Partial<PendingFocusPrompt> & { at?: unknown };
    if (
      typeof parsed.botId !== "string" ||
      typeof parsed.immediate !== "boolean" ||
      typeof parsed.at !== "number" ||
      Date.now() - parsed.at > TTL_MS
    ) {
      clearFocusPrompt();
      return null;
    }
    return { botId: parsed.botId, immediate: parsed.immediate };
  } catch (error) {
    console.warn("Could not read the new bot focus prompt", error);
    return null;
  }
}

export function clearFocusPrompt(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch (error) {
    console.warn("Could not clear the new bot focus prompt", error);
  }
}
