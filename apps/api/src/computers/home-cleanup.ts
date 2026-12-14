import type { LocalAgentHomeStore } from "@rakazo/adapters";
import {
  HOME_CACHE_SWEEP_INTERVAL_MS,
  RemoteDiskAgentHomeStore,
  sweepHomeCache,
  unwrapObjectAgentHomeStore,
} from "@rakazo/adapters";
import { getLogger } from "@rakazo/logging";
import { emailErrorLogger } from "../email/email.js";
import { startPeriodicSweep } from "../http/periodic-sweep.js";
import type { HomeRetentionDeps } from "./home-retention.js";
import { homeRetentionSweep } from "./home-retention.js";

export function startHomeCleanup(
  home: LocalAgentHomeStore,
  retention?: Omit<HomeRetentionDeps, "remoteDiskHome" | "onError">,
) {
  const stopHomeCache = startPeriodicSweep(
    () => sweepHomeCache(home),
    (error) => getLogger().error("home cache cleanup", error),
    HOME_CACHE_SWEEP_INTERVAL_MS,
  );

  // Hosts without billing still clear local caches but keep every saved home.
  const remoteDiskHome = home instanceof RemoteDiskAgentHomeStore ? home : undefined;
  if (!retention || !(remoteDiskHome || unwrapObjectAgentHomeStore(home))) return stopHomeCache;

  const onError = emailErrorLogger("saved home retention failed");
  const stopRetention = startPeriodicSweep(
    homeRetentionSweep({ ...retention, remoteDiskHome, onError }),
    onError,
  );
  return async () => {
    await Promise.all([stopHomeCache(), stopRetention()]);
  };
}
