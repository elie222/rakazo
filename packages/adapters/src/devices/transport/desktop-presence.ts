export const DESKTOP_PING_INTERVAL_MS = 25_000;

/** A connection is live only if its heartbeat is strictly newer than this cutoff. */
export function desktopHeartbeatAfter(now = Date.now()): Date {
  return new Date(now - 3 * DESKTOP_PING_INTERVAL_MS);
}
