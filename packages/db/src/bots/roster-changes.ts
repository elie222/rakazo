import type { RealtimeFanout } from "@rakazo/adapter-kit";
import { abortableDelay } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import type { PrismaClient } from "../database/client.js";
import { retryWhileDatabaseUnavailable } from "../database/database-outage.js";
import { runAsSystem } from "../database/row-security.js";
import { ChangeLatch, threadTopic } from "../threads/event-stream.js";

/** Who may see a roster change: every member of these Spaces, and these people. */
export type RosterChange = { spaceIds?: readonly string[]; userIds?: readonly string[] };

/**
 * A chat-only burst updates the sidebar without invalidating Space membership. "own" says the
 * member's own state (a mute or a snooze) may have changed too, which a hidden tab still re-reads.
 */
export type RosterSignal = "chat" | "own" | void;

/** What a member's sidebar shows: their Spaces, and the chats in them. */
export type RosterScope = { spaceIds: readonly string[]; threadIds: readonly string[] };

/** A streaming reply changes its chat often; the sidebar refetches at most this often. */
export const ROSTER_SIGNAL_SPACING_MS = 10_000;
const IDLE_WAIT_MS = 60_000;

const spaceTopic = (spaceId: string) => `roster-space:${spaceId}`;
const userTopic = (userId: string) => `roster-user:${userId}`;

const PUBLISH_RETRY_MS = 15_000;

/**
 * Apps re-read the roster only on these signals, so a publish rides out a short database outage in
 * the background, without holding up the change. Past that it gives up; apps catch up when their
 * stream reopens.
 */
export function publishRosterChange(
  realtime: RealtimeFanout | undefined,
  change: RosterChange,
  options: { sleep?: (ms: number) => Promise<void>; waitForDelivery?: boolean } = {},
): Promise<void> {
  if (!realtime) return Promise.resolve();
  const topics = [
    ...(change.spaceIds ?? []).map(spaceTopic),
    ...(change.userIds ?? []).map(userTopic),
  ];
  const deliveries = topics.map((topic) =>
    retryWhileDatabaseUnavailable(() => realtime.publish(topic, ""), {
      source: "roster signal",
      waitMs: PUBLISH_RETRY_MS,
      sleep: options.sleep,
    }).catch((error: unknown) => getLogger().warn("roster signal not published", { error })),
  );
  // Short-lived commands close their database pool on exit.
  if (options.waitForDelivery) return Promise.all(deliveries).then(() => undefined);
  return Promise.resolve();
}

export function loadRosterScope(prisma: PrismaClient, userId: string): Promise<RosterScope> {
  return runAsSystem("roster signals across the member's Spaces", async () => {
    const memberships = await prisma.spaceMember.findMany({
      where: { userId },
      select: { spaceId: true },
    });
    const spaceIds = memberships.map((membership) => membership.spaceId);
    const threads = await prisma.thread.findMany({
      // Another member's private chat is not theirs to hear about, even as a bare signal.
      where: {
        spaceId: { in: spaceIds },
        helperBotId: null,
        OR: [{ memberUserId: null }, { memberUserId: userId }],
      },
      select: { id: true },
    });
    return { spaceIds, threadIds: threads.map((thread) => thread.id) };
  });
}

/**
 * Signals once when following starts, then whenever the member's sidebar may have changed: a
 * roster change published for them or one of their Spaces, or any event in a chat of those
 * Spaces. Signals carry no content beyond whether the member's own state may have changed, which
 * a hidden tab needs to know to suppress a notification for a mute it has not read yet. The scope
 * is re-read after each wake so new chats and Spaces join, and signals are spaced so a burst
 * becomes one.
 */
export async function* followRosterChanges(
  realtime: RealtimeFanout,
  userId: string,
  loadScope: () => Promise<RosterScope>,
  signal?: AbortSignal,
  spacingMs = ROSTER_SIGNAL_SPACING_MS,
): AsyncGenerator<RosterSignal> {
  let rosterPending = false;
  let ownPending = false;
  const latch = new ChangeLatch();
  const subscriptions = new Map<string, () => Promise<void>>();
  const watch = async () => {
    const scope = await loadScope();
    const rosterTopics = new Set([userTopic(userId), ...scope.spaceIds.map(spaceTopic)]);
    const topics = new Set([...rosterTopics, ...scope.threadIds.map(threadTopic)]);
    for (const [topic, unsubscribe] of subscriptions) {
      if (topics.has(topic)) continue;
      subscriptions.delete(topic);
      await unsubscribe();
    }
    for (const topic of topics) {
      if (subscriptions.has(topic)) continue;
      const roster = rosterTopics.has(topic);
      const own = topic === userTopic(userId);
      subscriptions.set(
        topic,
        await realtime.subscribe(topic, () => {
          rosterPending ||= roster;
          ownPending ||= own;
          latch.notify();
        }),
      );
    }
  };
  try {
    await watch();
    let seen = latch.generation;
    rosterPending = false;
    ownPending = false;
    // The first signal tells the client push works, and covers what it missed while away.
    yield "own";
    while (!signal?.aborted) {
      await latch.waitForChange(seen, IDLE_WAIT_MS, signal);
      if (signal?.aborted) return;
      if (latch.generation === seen) {
        // An idle check also picks up chats a missed roster signal never told this stream about.
        await watch().catch(() => undefined);
        continue;
      }
      seen = latch.generation;
      const chatOnly = !rosterPending;
      const own = ownPending;
      rosterPending = false;
      ownPending = false;
      // A failed re-read keeps the chats already watched; the next wake tries again.
      await watch().catch(() => undefined);
      yield own ? "own" : chatOnly ? "chat" : undefined;
      await abortableDelay(spacingMs, signal);
    }
  } finally {
    await Promise.all([...subscriptions.values()].map((unsubscribe) => unsubscribe()));
  }
}
