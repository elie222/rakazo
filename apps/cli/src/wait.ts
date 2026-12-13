import type { PublicTask } from "@rakazo/contracts";
import { abortableDelay } from "@rakazo/core";
import type { Client } from "./client.js";
import { ApiError } from "./client.js";
import { terminalText } from "./output.js";

// Waits between quick drops, long enough in all to outlast a server restart.
const RECONNECT_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 16_000];

function isRetryableApiError(error: ApiError): boolean {
  return error.status === 408 || error.status === 429 || error.status >= 500;
}

/** Follows a task until it settles, reconnecting when a stream ends early. */
export async function waitFor(
  client: Pick<Client, "followTask">,
  task: PublicTask,
  delay = abortableDelay,
): Promise<PublicTask> {
  let last = task;
  // Reconnects after a dropped or closed stream; only quick drops with no news count against it.
  for (let quickDrops = 0; last.status === "working"; ) {
    const before = last.updated_at;
    const openedAt = Date.now();
    try {
      for await (const next of client.followTask(task.id)) last = next;
    } catch (error) {
      if (error instanceof ApiError && !isRetryableApiError(error)) throw error;
      process.stderr.write(
        `Reconnecting: ${terminalText(error instanceof Error ? error.message : String(error))}\n`,
      );
    }
    const quick = Date.now() - openedAt < 30_000 && last.updated_at === before;
    quickDrops = quick ? quickDrops + 1 : 0;
    if (last.status === "working" && quickDrops > 0) {
      const wait = RECONNECT_DELAYS_MS[quickDrops - 1];
      if (wait === undefined)
        throw new Error(`Lost the connection while task ${task.id} was still working`);
      await delay(wait);
    }
  }
  return last;
}
