import type { RealtimeFanout } from "@rakazo/adapter-kit";
import type { ChatAlert } from "@rakazo/contracts";
import { ChatAlertSchema } from "@rakazo/contracts";

/** Transient: an alert published while the user has no app open is not replayed. */
export interface ChatAlerts {
  publish(userId: string, alert: ChatAlert): Promise<void>;
  /** Only alerts for `spaceId`, so other spaces never crowd them out of the queue. */
  follow(
    userId: string,
    spaceId: string,
    signal?: AbortSignal,
    onListening?: (connected: boolean) => void,
  ): AsyncGenerator<ChatAlert>;
}

/** Bound each stream even when its client stops reading. */
const MAX_QUEUED_ALERTS = 20;

export function chatAlertTopic(userId: string): string {
  return `chat-alerts:${userId}`;
}

/**
 * Without a realtime fanout nothing is published and the stream stays open and empty. A failed
 * subscribe ends the stream with that error, so the app reconnects.
 */
export function createChatAlerts(realtime?: RealtimeFanout): ChatAlerts {
  return {
    async publish(userId, alert) {
      await realtime?.publish(chatAlertTopic(userId), JSON.stringify(alert));
    },
    async *follow(userId, spaceId, signal, onListening) {
      const queue: ChatAlert[] = [];
      let connected = false;
      let backedUp = false;
      const connectionChanged = (on: boolean) => {
        connected = on;
        if (!backedUp) onListening?.(on);
      };
      let wake: (() => void) | undefined;
      const unsubscribe = realtime
        ? await realtime.subscribe(chatAlertTopic(userId), (payload) => {
            let parsed: unknown;
            try {
              parsed = JSON.parse(payload);
            } catch {
              return;
            }
            const alert = ChatAlertSchema.safeParse(parsed);
            if (!alert.success || alert.data.spaceId !== spaceId) return;
            // Preserve alerts for which push was already suppressed. Hand a stalled desktop
            // back to push until it drains the queue. Other clients keep the newest alerts.
            if (queue.length === MAX_QUEUED_ALERTS) {
              if (backedUp) return;
              queue.shift();
            }
            queue.push(alert.data);
            // Leave room for alerts in flight while the server clears the live mark.
            if (onListening && queue.length >= MAX_QUEUED_ALERTS / 2 && !backedUp) {
              backedUp = true;
              onListening(false);
            }
            wake?.();
          })
        : async () => {};
      let unwatch: (() => void) | undefined;
      try {
        if (realtime && onListening && !signal?.aborted) {
          if (realtime.watchConnection) unwatch = realtime.watchConnection(connectionChanged);
          else connectionChanged(true);
        }
        while (!signal?.aborted) {
          const next = queue.shift();
          if (next) {
            yield next;
            continue;
          }
          if (backedUp) {
            backedUp = false;
            if (connected) onListening?.(true);
          }
          await new Promise<void>((resolve) => {
            const done = () => {
              wake = undefined;
              signal?.removeEventListener("abort", done);
              resolve();
            };
            wake = done;
            signal?.addEventListener("abort", done, { once: true });
            if (signal?.aborted) done();
          });
        }
      } finally {
        wake = undefined;
        unwatch?.();
        await unsubscribe();
      }
    },
  };
}
