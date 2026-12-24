import { createHash } from "node:crypto";
import type { ChangeHistoryStats, RealtimeFanout } from "@rakazo/adapter-kit";
import type { NotificationResumeReason, SpaceChangeKind } from "@rakazo/contracts";
import { WakeLatch } from "@rakazo/core";
import { organizationChangesTopic, spaceChangesTopic } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { HEARTBEAT_MS } from "./shared.js";

export type ChangeScopes = Map<string, Set<SpaceChangeKind>>;

type ResumeDiagnostics = {
  clientAttempt?: number;
  clientReason?: NotificationResumeReason;
  spacePaused?: boolean;
  rosterEnabled?: boolean;
};

type ReplayReason =
  | "cursor_matched"
  | "empty_cursor"
  | "malformed_cursor"
  | "scope_mismatch"
  | "listener_disconnected"
  | "history_empty"
  | "cursor_evicted"
  | "cursor_missing";

function classifyFallbackReason(
  cursor: string,
  scope: string | undefined,
  id: string | undefined,
  scopeKey: string,
  stats: ChangeHistoryStats | undefined,
): Exclude<ReplayReason, "cursor_matched"> {
  if (!cursor) return "empty_cursor";
  if (!id) return "malformed_cursor";
  if (scope !== scopeKey) return "scope_mismatch";
  if (stats && !stats.connected) return "listener_disconnected";
  if (stats && stats.historySize === 0) return "history_empty";
  if (stats?.evicted) return "cursor_evicted";
  return "cursor_missing";
}

/** Only the current subscription's authorized topics can become frames, including during replay. */
export async function* resumeChanges(
  realtime: RealtimeFanout,
  scopes: ChangeScopes,
  userId: string,
  cursor: string,
  signal: AbortSignal,
  diagnostics?: ResumeDiagnostics,
) {
  const organization = organizationChangesTopic(userId);
  const topics = new Map([...scopes].map(([scope, kinds]) => [spaceChangesTopic(scope), kinds]));
  const scopeKey = createHash("sha256")
    .update(
      JSON.stringify([organization, ...Array.from(topics, ([topic, kinds]) => [topic, ...kinds])]),
    )
    .digest("base64url");
  const pending = new Set<SpaceChangeKind | "organizations">();
  const latch = new WakeLatch();
  function add(topic: string, payload: string) {
    if (topic === organization) pending.add("organizations");
    const kinds = topics.get(topic);
    if (kinds) for (const kind of kinds) if (!payload || kind === payload) pending.add(kind);
  }

  const unsubscribe = [];
  try {
    // Subscribe before reading history so a change during setup lands in at least one set.
    for (const topic of [organization, ...topics.keys()]) {
      unsubscribe.push(
        await realtime.subscribe(topic, (payload) => {
          add(topic, payload);
          latch.wake();
        }),
      );
    }
    const [scope, id] = cursor.split(".");
    const stats = realtime.changeHistoryStats?.();
    const missed = scope === scopeKey && id ? realtime.changesSince?.(id) : undefined;
    const reason: ReplayReason = missed
      ? "cursor_matched"
      : classifyFallbackReason(cursor, scope, id, scopeKey, stats);
    if (missed) {
      for (const { topic, payload } of missed) add(topic, payload);
    } else {
      for (const topic of [organization, ...topics.keys()]) add(topic, "");
    }

    let previous: string | undefined;
    let loggedOpen = false;
    while (!signal.aborted) {
      // Snapshot before yielding. A disconnect midway through a batch must replay the whole batch.
      const checkpoint = realtime.changeCursor?.();
      const batch = [...pending];
      pending.clear();
      if (!loggedOpen) {
        loggedOpen = true;
        getLogger().info("notifications.subscribe.opened", {
          "notifications.mode": missed ? "resumed" : "full_replay",
          "notifications.reason": reason,
          "notifications.client_attempt": diagnostics?.clientAttempt,
          "notifications.client_reason": diagnostics?.clientReason,
          "notifications.missed_events": missed ? missed.length : null,
          "notifications.replayed_kinds": batch.length,
          "notifications.has_checkpoint": Boolean(checkpoint),
          "notifications.listener_connected": stats?.connected,
          "notifications.history_size": stats?.historySize,
          "notifications.history_evicted": stats?.evicted,
          "notifications.listener_uptime_ms": stats?.listenerUptimeMs,
          "notifications.space_paused": diagnostics?.spacePaused,
          "notifications.roster_enabled": diagnostics?.rosterEnabled,
        });
      }
      for (const spaceChange of batch) yield { spaceChange };
      if (checkpoint && checkpoint !== previous) {
        yield { checkpoint: `${scopeKey}.${checkpoint}` };
        previous = checkpoint;
      }
      await latch.wait(HEARTBEAT_MS, signal);
    }
  } finally {
    await Promise.all(unsubscribe.map((stop) => stop()));
  }
}
