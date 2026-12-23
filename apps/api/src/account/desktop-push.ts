import { ClientError } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import type { RouterDeps } from "../router.js";
import { HEARTBEAT_MS } from "../routes/shared.js";

/** Three missed heartbeats, so a desktop app that quit or crashed gets pushes within a minute. */
const DESKTOP_LIVE_MS = 3 * HEARTBEAT_MS;

type DesktopPushDeps = Pick<RouterDeps, "env" | "pushTokens">;

/**
 * Passes an alert stream's frames through while marking its session live for the stream's Space.
 * A desktop app on the stream shows that Space's alerts itself, so it gets no push for them. The
 * mark is renewed by time, not by heartbeat, since a busy stream may never reach one, and it is
 * cleared when the stream ends.
 */
export function desktopPresence(
  deps: DesktopPushDeps,
  context: { actor: { userId: string; spaceId: string }; sessionId?: string },
  displaysAlerts: boolean | undefined,
) {
  const sessionId = deps.env?.desktopPushEnabled ? context.sessionId : undefined;
  const { userId, spaceId } = context.actor;
  if (!sessionId || !displaysAlerts)
    return { onListening: undefined, follow: <T>(frames: AsyncIterable<T>) => frames };
  let markedAt = 0;
  let since: Date | undefined;
  let written: Date | undefined;
  const mark = (on: boolean, at: number) => {
    // Clearing names this stream's own mark: after a reload or Space switch, a newer stream of
    // the same session may have written its own since.
    const previous = written;
    if (!previous && on) since = new Date(at);
    written = on ? new Date(at + DESKTOP_LIVE_MS) : undefined;
    return deps.pushTokens
      .markDesktopLive?.(
        userId,
        sessionId,
        written && since ? { spaceId, since, until: written } : null,
        written ? undefined : previous,
      )
      .catch((error) => getLogger().warn("desktop live mark failed", { error }));
  };
  // Serialize disconnect, reconnect and heartbeat writes so an older update cannot win.
  let closed = false;
  let listening = false;
  let pending = Promise.resolve();
  const update = (on: boolean) => {
    listening = on;
    const at = Date.now();
    markedAt = at;
    pending = pending.then(() => {
      if (on || written) return mark(on, at);
    });
    return pending;
  };
  return {
    onListening(on: boolean) {
      if (!closed) return update(on);
    },
    async *follow<T>(frames: AsyncIterable<T>) {
      try {
        for await (const frame of frames) {
          if (listening && Date.now() - markedAt >= HEARTBEAT_MS) void update(true);
          yield frame;
        }
      } finally {
        closed = true;
        await update(false);
      }
    },
  };
}

/** Saves the calling session's desktop push token. A server that cannot push answers NOT_FOUND. */
export async function registerDesktopPush(
  deps: DesktopPushDeps,
  context: { actor: { userId: string }; sessionId?: string },
  token: string,
) {
  if (!deps.env?.desktopPushEnabled || !deps.pushTokens.saveDesktop)
    throw new ClientError("NOT_FOUND", "Desktop notifications are unavailable.");
  // A registration that lost a race with sign-out answers as signed out.
  if (
    !context.sessionId ||
    !(await deps.pushTokens.saveDesktop(context.actor.userId, token, context.sessionId))
  )
    throw new ClientError("UNAUTHORIZED", "Sign in again to receive notifications.");
  return { ok: true as const };
}
