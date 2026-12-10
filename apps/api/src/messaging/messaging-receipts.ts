import { randomUUID } from "node:crypto";
import type { MessagingReceipt, MessagingSurface } from "@rakazo/adapter-kit";
import { providerOfThreadId } from "@rakazo/adapters";
import { getLogger } from "@rakazo/logging";

// A reaction stays on the message, so it only goes on a late one: a fast reply
// is its own acknowledgement.
const RECEIPT_DELAY_MS: Record<MessagingReceipt, number> = {
  typing: 0,
  reaction: 60_000,
};

const RECEIPT_TIMEOUT_MS = 2000;

/** Platforms drop a working status after a while (Slack after two minutes), so it is set again. */
const WORKING_STATUS_REFRESH_MS = 60_000;
/** A message still unanswered after this long stops showing the bot as working. */
const WORKING_STATUS_MAX_MS = 60 * 60_000;

export interface MessagingReceipts {
  acknowledge(threadId: string, handle: string, handled: () => Promise<boolean>): void;
  stop(): void;
}

export function createMessagingReceipts(
  messaging: Pick<MessagingSurface, "platforms" | "acknowledge" | "setWorkingStatus">,
): MessagingReceipts {
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let stopped = false;

  const context = (name: string) => {
    const operationId = `messaging.${name}:${randomUUID()}`;
    return {
      operationId,
      traceId: operationId,
      spaceId: "",
      userId: "",
      signal: AbortSignal.timeout(RECEIPT_TIMEOUT_MS),
    };
  };
  const send = (threadId: string, handle: string) =>
    messaging.acknowledge(threadId, handle, context("acknowledge"));
  const setWorking = async (threadId: string, working: boolean) =>
    (await messaging.setWorkingStatus?.(threadId, working, context("working-status"))) ?? false;
  const logFailure = (error: unknown) => getLogger().error("messaging receipt error", error);
  const later = (delay: number, run: () => Promise<void>) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      run().catch(logFailure);
    }, delay);
    timer.unref?.();
    timers.add(timer);
  };

  /** Shows the bot working until the message is handled; a failed update stops the refreshes. */
  const showWorking = (threadId: string, handled: () => Promise<boolean>) => {
    const until = Date.now() + WORKING_STATUS_MAX_MS;
    const refresh = async () => {
      if (stopped) return;
      // The reply clears the status; a run that ends without one leaves it to clear here.
      if ((await handled()) || Date.now() >= until) {
        await setWorking(threadId, false);
        return;
      }
      await setWorking(threadId, true);
      later(WORKING_STATUS_REFRESH_MS, refresh);
    };
    setWorking(threadId, true)
      .then((shown) => {
        if (shown) later(WORKING_STATUS_REFRESH_MS, refresh);
      })
      .catch(logFailure);
  };

  return {
    acknowledge(threadId, handle, handled) {
      if (stopped) return;
      const provider = providerOfThreadId(threadId);
      const capabilities = messaging
        .platforms()
        .find((platform) => platform.provider === provider)?.capabilities;
      if (capabilities?.workingStatus) showWorking(threadId, handled);
      const receipt = capabilities?.receipt;
      if (!receipt) return;
      const delay = RECEIPT_DELAY_MS[receipt];
      if (delay <= 0) {
        send(threadId, handle).catch(logFailure);
        return;
      }
      later(delay, async () => {
        if ((await handled()) || stopped) return;
        await send(threadId, handle);
      });
    },
    stop() {
      stopped = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    },
  };
}
