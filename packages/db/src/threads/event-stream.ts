import type { RealtimeFanout } from "@rakazo/adapter-kit";
import type { ProductEvent } from "@rakazo/contracts";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { PrismaClient } from "../database/client.js";
import { JsonObject, readJsonColumn } from "../database/json-column.js";
import { currentDbContext } from "../database/row-security.js";
import { readRunTimingFields } from "../runs/run-timing.js";

const EVENT_BATCH_SIZE = 200;
const PUSH_CATCH_UP_MS = 30_000;
const POLL_ONLY_CATCH_UP_MS = 400;
const INCOMING_CALL_POLL_MS = 3_000;

type EphemeralProgressListener = (event: ProductEvent) => void;
/** In-process live streaming bus, strictly keyed by `${spaceId}\0${threadId}` to isolate tenants. */
const ephemeralProgressListeners = new Map<string, Set<EphemeralProgressListener>>();

function ephemeralKey(spaceId: string, threadId: string): string {
  return `${spaceId}\0${threadId}`;
}

/**
 * Broadcasts an ephemeral `thread.progress` update to live in-process subscribers of the same
 * tenant Space and thread without hitting Postgres. Uses `seq: 0` so durable cursors never drift.
 */
export function publishEphemeralThreadProgress(
  input: Omit<ProductEvent, "id" | "seq" | "createdAt" | "type">,
): void {
  const listeners = ephemeralProgressListeners.get(ephemeralKey(input.spaceId, input.threadId));
  if (!listeners?.size) return;
  const event: ProductEvent = {
    ...input,
    id: `ephemeral:${input.runId ?? input.botId}:${Date.now()}`,
    seq: 0,
    type: "thread.progress",
    createdAt: new Date().toISOString(),
  };
  for (const listener of listeners) listener(event);
}

function subscribeEphemeralThreadProgress(
  spaceId: string,
  threadId: string,
  listener: EphemeralProgressListener,
): () => void {
  const key = ephemeralKey(spaceId, threadId);
  let listeners = ephemeralProgressListeners.get(key);
  if (!listeners) {
    listeners = new Set();
    ephemeralProgressListeners.set(key, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) ephemeralProgressListeners.delete(key);
  };
}

/**
 * Timing metadata is returned by the transaction that recorded first output. Never rejects: the
 * event is committed, so a failed publish is only logged and the timing read falls back to none.
 */
export async function notifyCommittedEvent(
  prisma: PrismaClient,
  realtime: RealtimeFanout | undefined,
  threadId: string,
  seq: number,
  firstResponseRunId?: string,
): Promise<void> {
  await notifyRealtime(realtime, threadId, seq);
  if (!firstResponseRunId) return;
  getLogger().info("run.first_response", {
    "run.id": firstResponseRunId,
    ...(await readRunTimingFields(prisma, firstResponseRunId)),
  });
}

export async function notifyRealtime(
  realtime: RealtimeFanout | undefined,
  threadId: string,
  cursor: number,
): Promise<void> {
  // Async, so a fanout that throws before returning a promise is caught as well.
  const publish = async () => realtime?.publish(threadTopic(threadId), JSON.stringify({ cursor }));
  await bestEffort("publish thread change", publish());
}

export async function eventsAfter(
  prisma: PrismaClient,
  threadId: string,
  cursor: number,
  limit?: number,
) {
  return prisma.event.findMany({
    where: { threadId, seq: { gt: cursor } },
    orderBy: { seq: "asc" },
    ...(limit ? { take: limit } : {}),
  });
}

export async function* followThreadEvents(
  prisma: PrismaClient,
  threadId: string,
  cursor: number,
  realtime?: RealtimeFanout,
  signal?: AbortSignal,
  catchUpMs = realtime ? PUSH_CATCH_UP_MS : POLL_ONLY_CATCH_UP_MS,
): AsyncGenerator<ProductEvent> {
  let seq = cursor;
  const latch = new ChangeLatch();
  let dbDirty = true;
  // Latest ephemeral progress per runId, coalesced so slow consumers never accumulate backlog.
  const pendingEphemeral = new Map<string, ProductEvent>();
  const ephemeralSeenRuns = new Set<string>();
  const dbContext = currentDbContext();
  const tenantSpaceId = dbContext?.kind === "tenant" ? dbContext.spaceId : undefined;
  const unsubscribeEphemeral = tenantSpaceId
    ? subscribeEphemeralThreadProgress(tenantSpaceId, threadId, (event) => {
        if (event.spaceId !== tenantSpaceId) return;
        pendingEphemeral.set(event.runId ?? event.botId, event);
        latch.notify();
      })
    : undefined;
  const unsubscribe = realtime
    ? await realtime
        .subscribe(threadTopic(threadId), () => {
          dbDirty = true;
          latch.notify();
        })
        .catch(() => async () => {})
    : async () => {};
  try {
    while (!signal?.aborted) {
      const observedGeneration = latch.generation;
      if (pendingEphemeral.size > 0) {
        const queued = [...pendingEphemeral.values()];
        pendingEphemeral.clear();
        for (const event of queued) {
          if (event.runId) ephemeralSeenRuns.add(event.runId);
          yield event;
        }
      }
      if (dbDirty) {
        dbDirty = false;
        let batchSize = 0;
        do {
          const events = await eventsAfter(prisma, threadId, seq, EVENT_BATCH_SIZE);
          batchSize = events.length;
          for (const event of events) {
            seq = event.seq;
            const mapped = mapProductEvent(event);
            const runId = mapped.runId;
            if (
              mapped.type === "thread.progress" &&
              runId &&
              ephemeralSeenRuns.has(runId) &&
              mapped.payload.streaming === true &&
              typeof mapped.payload.delta === "string"
            ) {
              // This live stream already delivered newer full-text ephemeral progress for this run.
              continue;
            }
            if (runId && (mapped.type !== "thread.progress" || mapped.payload.reset === true)) {
              ephemeralSeenRuns.delete(runId);
            }
            yield mapped;
          }
        } while (batchSize === EVENT_BATCH_SIZE && !signal?.aborted);
      }
      if (signal?.aborted) break;
      const beforeWait = latch.generation;
      await latch.waitForChange(observedGeneration, catchUpMs, signal);
      // If waitForChange returned because of catchUpMs timeout (no notification), poll DB once.
      if (latch.generation === beforeWait) dbDirty = true;
    }
  } finally {
    unsubscribeEphemeral?.();
    await unsubscribe();
  }
}

const THREAD_TOPIC = "thread:";

export function threadTopic(threadId: string): string {
  return `${THREAD_TOPIC}${threadId}`;
}

/** The same fanout, also telling `onThread` about each thread change this process publishes. */
export function observeThreadChanges(
  realtime: RealtimeFanout,
  onThread: (threadId: string) => void,
): RealtimeFanout {
  return {
    describe: () => realtime.describe(),
    publish: async (topic, payload) => {
      // The change is committed whether or not other processes heard about it.
      try {
        await realtime.publish(topic, payload);
      } finally {
        if (topic.startsWith(THREAD_TOPIC)) onThread(topic.slice(THREAD_TOPIC.length));
      }
    },
    subscribe: (topic, onMessage) => realtime.subscribe(topic, onMessage),
    close: () => realtime.close(),
  };
}

export function mapProductEvent(event: {
  id: string;
  spaceId: string;
  threadId: string;
  botId: string;
  seq: number;
  type: string;
  payload: unknown;
  runId: string | null;
  createdAt: Date;
}): ProductEvent {
  return {
    id: event.id,
    spaceId: event.spaceId,
    threadId: event.threadId,
    botId: event.botId,
    seq: event.seq,
    type: event.type as ProductEvent["type"],
    runId: event.runId ?? undefined,
    createdAt: event.createdAt.toISOString(),
    payload: readJsonColumn(
      JsonObject,
      event.payload,
      { table: "events", column: "payload", id: event.id },
      { fallback: {} },
    ),
  };
}

/** One account stream; signals carry no content, and a periodic re-read covers a missed publish. */
export async function* followIncomingCallSignals(
  realtime: RealtimeFanout | undefined,
  userId: string,
  signal?: AbortSignal,
): AsyncGenerator<void> {
  const latch = new ChangeLatch();
  const unsubscribe = await realtime
    ?.subscribe(`incoming-calls:${userId}`, () => latch.notify())
    .catch(() => undefined);
  // Without fanout each wake re-reads every ringing request, so poll gently.
  const catchUpMs = unsubscribe ? PUSH_CATCH_UP_MS : INCOMING_CALL_POLL_MS;
  try {
    let seen = latch.generation;
    yield;
    while (!signal?.aborted) {
      await latch.waitForChange(seen, catchUpMs, signal);
      if (signal?.aborted) return;
      seen = latch.generation;
      yield;
    }
  } finally {
    await unsubscribe?.();
  }
}

export class ChangeLatch {
  generation = 0;
  private wake: (() => void) | undefined;

  notify(): void {
    this.generation += 1;
    this.wake?.();
  }

  async waitForChange(expected: number, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (this.generation !== expected || signal?.aborted) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", finish);
        if (this.wake === finish) this.wake = undefined;
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      this.wake = finish;
      signal?.addEventListener("abort", finish, { once: true });
      if (this.generation !== expected || signal?.aborted) finish();
    });
  }
}
