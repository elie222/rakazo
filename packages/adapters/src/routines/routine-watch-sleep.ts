import type { JobPublisher } from "@rakazo/adapter-kit";
import { computerSleepJob } from "@rakazo/adapter-kit";
import { bestEffort } from "@rakazo/logging";
import {
  computerIdleSleepEnabled,
  routineSleepNotAfter,
  scheduleComputerSleep,
} from "../computers/computer-idle.js";

export const CHECK_TIMEOUT_MS = 60_000;

export function scheduleWatchSleep(jobs: JobPublisher, computerId: string, started: boolean) {
  if (!computerIdleSleepEnabled()) return;
  // The sleep job is also the fallback if the worker dies during the command.
  const deadline = new Date(Date.now() + CHECK_TIMEOUT_MS + 5_000);
  if (!started) {
    scheduleComputerSleep(jobs, computerId, undefined, deadline);
    return;
  }
  const idle = routineSleepNotAfter();
  const job = computerSleepJob(computerId, idle > deadline ? idle : deadline);
  let advance: ((at: Date) => Promise<void>) | undefined;
  const pending = bestEffort(
    "schedule watch sleep",
    jobs.enqueue(job, (move) => {
      advance = move;
    }),
  );
  return async () => {
    const at = process.env.ROUTINE_SANDBOX_IDLE_MS?.trim() ? idle : new Date(Date.now() + 30_000);
    await pending;
    if (at < deadline) await bestEffort("advance watch sleep", advance?.(at));
  };
}
