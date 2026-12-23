import { createHash } from "node:crypto";
import type { RealtimeFanout } from "@rakazo/adapter-kit";
import type { SpaceChangeKind } from "@rakazo/contracts";
import { WakeLatch } from "@rakazo/core";
import { organizationChangesTopic, spaceChangesTopic } from "@rakazo/db";
import { HEARTBEAT_MS } from "./shared.js";

export type ChangeScopes = Map<string, Set<SpaceChangeKind>>;

/** Only the current subscription's authorized topics can become frames, including during replay. */
export async function* resumeChanges(
  realtime: RealtimeFanout,
  scopes: ChangeScopes,
  userId: string,
  cursor: string,
  signal: AbortSignal,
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
    const missed = scope === scopeKey && id ? realtime.changesSince?.(id) : undefined;
    if (missed) {
      for (const { topic, payload } of missed) add(topic, payload);
    } else {
      for (const topic of [organization, ...topics.keys()]) add(topic, "");
    }

    let previous: string | undefined;
    while (!signal.aborted) {
      // Snapshot before yielding. A disconnect midway through a batch must replay the whole batch.
      const checkpoint = realtime.changeCursor?.();
      const batch = [...pending];
      pending.clear();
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
