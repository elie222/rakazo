import { randomUUID } from "node:crypto";
import type { MessagingReceipt, MessagingSurface } from "@rakazo/adapter-kit";
import { providerOfThreadId } from "@rakazo/adapters";
import { getLogger } from "@rakazo/logging";

const RECEIPT_DELAY_MS: Record<MessagingReceipt, number> = {
  typing: 0,
  // A reaction receipt (Slack) goes on as soon as the message is accepted, as the busy
  // signal, and is swapped for a done mark once the answer is out.
  reaction: 0,
};

const RECEIPT_TIMEOUT_MS = 2000;

/** How often a busy reaction first checks whether its message has been answered. */
const COMPLETION_POLL_MS = 1500;
/** Unanswered checks back off exponentially, doubling the delay up to this ceiling. */
const COMPLETION_POLL_MAX_MS = 30_000;
/**
 * A watch stops checking after this long, even if the run never finishes (for example a run
 * left in waiting_input). The busy reaction then stays as it is.
 */
const COMPLETION_WATCH_MAX_MS = 30 * 60 * 1000;
/** Most completion watches kept at once; past this, the oldest watch is dropped. */
const COMPLETION_MAX_WATCHES = 1000;
const COMPLETION_MAX_FAILURES = 5;

export interface MessagingReceipts {
  acknowledge(threadId: string, handle: string, handled: () => Promise<boolean>): void;
  stop(): void;
}

export function createMessagingReceipts(
  messaging: Pick<MessagingSurface, "platforms" | "acknowledge" | "completeReceipt">,
): MessagingReceipts {
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let stopped = false;

  const context = (kind: string) => {
    const operationId = `messaging.${kind}:${randomUUID()}`;
    return {
      operationId,
      traceId: operationId,
      spaceId: "",
      userId: "",
      signal: AbortSignal.timeout(RECEIPT_TIMEOUT_MS),
    };
  };
  const send = (threadId: string, handle: string): Promise<void> =>
    messaging.acknowledge(threadId, handle, context("acknowledge"));
  const complete = (threadId: string, handle: string): Promise<void> =>
    messaging.completeReceipt?.(threadId, handle, context("completeReceipt")) ?? Promise.resolve();
  const logFailure = (error: unknown) => getLogger().error("messaging receipt error", error);

  const later = (ms: number, run: () => void) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      run();
    }, ms);
    timer.unref?.();
    timers.add(timer);
  };

  interface CompletionWatch {
    timer: ReturnType<typeof setTimeout> | undefined;
    dropped: boolean;
  }
  // Insertion order, so the first entry is the oldest watch.
  const watches = new Set<CompletionWatch>();

  const drop = (entry: CompletionWatch) => {
    entry.dropped = true;
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      timers.delete(entry.timer);
      entry.timer = undefined;
    }
    watches.delete(entry);
  };

  /**
   * Swaps the busy reaction for the done mark once `handled` says the answer is out.
   * Checks start every COMPLETION_POLL_MS and back off up to COMPLETION_POLL_MAX_MS while the
   * answer is still out, and give up after COMPLETION_WATCH_MAX_MS, so an unfinished run
   * cannot keep a watch polling for as long as the process runs.
   */
  const watch = (threadId: string, handle: string, handled: () => Promise<boolean>) => {
    if (stopped) return;
    while (watches.size >= COMPLETION_MAX_WATCHES) {
      const oldest = watches.values().next().value;
      if (!oldest) break;
      drop(oldest);
    }
    const entry: CompletionWatch = { timer: undefined, dropped: false };
    watches.add(entry);
    const deadline = Date.now() + COMPLETION_WATCH_MAX_MS;

    const schedule = (delay: number, failures: number) => {
      if (stopped || entry.dropped) return;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        drop(entry);
        return;
      }
      const timer = setTimeout(
        () => {
          timers.delete(timer);
          entry.timer = undefined;
          void check(delay, failures);
        },
        Math.min(delay, remaining),
      );
      timer.unref?.();
      timers.add(timer);
      entry.timer = timer;
    };

    const check = async (delay: number, failures: number) => {
      if (stopped || entry.dropped) return;
      try {
        const done = await handled();
        if (stopped || entry.dropped) return;
        if (!done) {
          schedule(Math.min(delay * 2, COMPLETION_POLL_MAX_MS), 0);
          return;
        }
        await complete(threadId, handle);
        drop(entry);
      } catch (error) {
        logFailure(error);
        // A failed check or swap is tried again on the next poll, a few times at most.
        if (failures + 1 < COMPLETION_MAX_FAILURES) {
          schedule(Math.min(delay * 2, COMPLETION_POLL_MAX_MS), failures + 1);
        } else {
          drop(entry);
        }
      }
    };

    schedule(COMPLETION_POLL_MS, 0);
  };

  return {
    acknowledge(threadId, handle, handled) {
      if (stopped) return;
      const provider = providerOfThreadId(threadId);
      const receipt = messaging.platforms().find((platform) => platform.provider === provider)
        ?.capabilities.receipt;
      if (!receipt) return;
      const delay = RECEIPT_DELAY_MS[receipt];
      const react = async () => {
        await send(threadId, handle).catch(logFailure);
        if (receipt === "reaction" && messaging.completeReceipt) watch(threadId, handle, handled);
      };
      if (delay <= 0) {
        void react();
        return;
      }
      later(delay, () => {
        void (async () => {
          if ((await handled()) || stopped) return;
          await react();
        })().catch(logFailure);
      });
    },
    stop() {
      stopped = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      for (const entry of watches) entry.dropped = true;
      watches.clear();
    },
  };
}
