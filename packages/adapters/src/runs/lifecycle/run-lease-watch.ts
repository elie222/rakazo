import { runLeaseTopic } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { ExecutorDeps } from "../executor/executor-deps.js";

const UNSIGNALLED_LEASE_CHECK_MS = 1_000;

export function watchRunLease(
  { realtime }: Pick<ExecutorDeps, "realtime">,
  runId: string,
  read: (active: () => boolean) => Promise<void>,
) {
  let active = true;
  let checking = false;
  let again = false;
  const check = () => {
    if (!active) return;
    if (checking) {
      again = true;
      return;
    }
    checking = true;
    void bestEffort(
      "check run lease",
      read(() => active),
    ).finally(() => {
      checking = false;
      if (again) {
        again = false;
        check();
      }
    });
  };
  const subscribed = realtime
    ? bestEffort(
        "watch run lease",
        realtime.subscribe(runLeaseTopic(runId), check).then((unsubscribe) => {
          check();
          return unsubscribe;
        }),
      )
    : Promise.resolve(undefined);
  const backup = realtime?.describe().capabilities.distributed
    ? undefined
    : setInterval(check, UNSIGNALLED_LEASE_CHECK_MS);
  backup?.unref?.();
  return {
    async stop() {
      active = false;
      clearInterval(backup);
      await (await subscribed)?.();
    },
  };
}
