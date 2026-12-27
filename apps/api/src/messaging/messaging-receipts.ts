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

/** How often a busy reaction checks whether its message has been answered. */
const COMPLETION_POLL_MS = 1500;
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

  /** Swaps the busy reaction for the done mark once `handled` says the answer is out. */
  const watch = (
    threadId: string,
    handle: string,
    handled: () => Promise<boolean>,
    failures = 0,
  ) => {
    if (stopped) return;
    later(COMPLETION_POLL_MS, () => {
      (async () => {
        if (stopped) return;
        if (!(await handled())) {
          watch(threadId, handle, handled);
          return;
        }
        if (stopped) return;
        await complete(threadId, handle);
      })().catch((error: unknown) => {
        logFailure(error);
        // A failed check or swap is tried again on the next poll, a few times at most.
        if (failures + 1 < COMPLETION_MAX_FAILURES) watch(threadId, handle, handled, failures + 1);
      });
    });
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
    },
  };
}
