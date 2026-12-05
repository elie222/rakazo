/**
 * When the app's ts.net connections start or stop going over built-in Tailscale. Kept apart from
 * `tailscale.ts` so the live stream can follow it without loading the native module.
 */
const listeners = new Set<() => void>();

/** Calls `listener` each time the app's ts.net connections switch way. */
export function subscribeTailnetRoute(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function noteTailnetRouteChanged(): void {
  for (const listener of [...listeners]) listener();
}
