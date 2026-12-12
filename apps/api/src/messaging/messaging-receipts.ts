import { randomUUID } from "node:crypto";
import type { MessagingReceipt, MessagingSurface } from "@rakazo/adapter-kit";
import { providerOfThreadId } from "@rakazo/adapters";
import { bestEffort, getLogger } from "@rakazo/logging";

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
    // A check still in flight when the receipts stopped schedules nothing more.
    if (stopped) return;
    const timer = setTimeout(() => {
      timers.delete(timer);
      run().catch(logFailure);
    }, delay);
    timer.unref?.();
    timers.add(timer);
  };

  /** Unanswered messages per thread: a thread shows one status for all of them. */
  const waiting = new Map<string, number>();
  /** Each thread's latest status write, so the next one goes after it. */
  const writes = new Map<string, Promise<boolean>>();
  /** Writes the thread's status after its earlier writes, as it stands when the write starts. */
  const update = (threadId: string) => {
    const next = () => setWorking(threadId, waiting.has(threadId));
    const write = writes.get(threadId)?.then(next, next) ?? next();
    writes.set(threadId, write);
    const forget = () => {
      if (writes.get(threadId) === write) writes.delete(threadId);
    };
    write.then(forget, forget);
    return write;
  };
  /** Stops showing one message; the status stays while the thread has others. */
  const release = async (threadId: string, clear: boolean) => {
    const left = (waiting.get(threadId) ?? 1) - 1;
    if (left > 0) waiting.set(threadId, left);
    else waiting.delete(threadId);
    // A reply in the thread cleared the status for every message waiting there.
    if (clear) await update(threadId);
  };

  /** Shows the bot working until the message is handled; a failed update stops the refreshes. */
  const showWorking = async (threadId: string, handled: () => Promise<boolean>) => {
    // A redelivered message may already be answered.
    if (await handled()) return;
    waiting.set(threadId, (waiting.get(threadId) ?? 0) + 1);
    let held = true;
    const done = async (clear: boolean) => {
      if (!held) return;
      held = false;
      await release(threadId, clear);
    };
    const until = Date.now() + WORKING_STATUS_MAX_MS;
    const show = async (): Promise<void> => {
      if (stopped) return;
      const answered = (await handled()) || Date.now() >= until;
      // Receipts stopped while the check ran: Slack drops the status on its own.
      if (stopped) return;
      if (answered) return done(true);
      if (!(await update(threadId))) return done(false);
      // A reply that went out while the status was being set would leave it showing.
      if (await handled()) return done(true);
      later(WORKING_STATUS_REFRESH_MS, showOrRelease);
    };
    const showOrRelease = () =>
      show().catch(async (error: unknown) => {
        // A write that timed out may still land after the reply, so clear it to be sure.
        await bestEffort("clear the working status", done(true));
        throw error;
      });
    await showOrRelease();
  };

  return {
    acknowledge(threadId, handle, handled) {
      if (stopped) return;
      const provider = providerOfThreadId(threadId);
      const capabilities = messaging
        .platforms()
        .find((platform) => platform.provider === provider)?.capabilities;
      if (capabilities?.workingStatus) showWorking(threadId, handled).catch(logFailure);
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
