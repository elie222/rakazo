import type { DeviceWork } from "@rakazo/contracts";
import { APP_USAGE_TODAY, DeviceActions } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging/best-effort";
import { usePathname } from "expo-router";
import { useEffect, useSyncExternalStore } from "react";
import { rpc } from "../api/api";
import { useSpaceChanges } from "../api/roster-signals";
import { appUsageSupported, readTodayUsage } from "./app-usage";
import {
  loadPhoneCredential,
  phoneCredentialToken,
  subscribePhoneCredential,
} from "./paired-phone";

const UNAVAILABLE = { status: "unavailable" } as const;

async function perform(work: DeviceWork): Promise<unknown> {
  const action = DeviceActions[APP_USAGE_TODAY];
  if (work.action !== APP_USAGE_TODAY || work.actionVersion !== action.version) return UNAVAILABLE;
  const input = action.input.safeParse(work.input);
  return input.success ? readTodayUsage(input.data.app) : UNAVAILABLE;
}

async function drain() {
  const paired = await loadPhoneCredential();
  if (!paired) return;
  // A claim returns a bounded batch, so claim again until nothing is left.
  for (;;) {
    const { work } = await rpc("devices/claim", { deviceToken: paired.token });
    if (work.length === 0) return;
    // Each item is answered on its own, so one failure leaves the rest to their own answers.
    for (const item of work) {
      const result = (await bestEffort("perform paired phone work", perform(item))) ?? UNAVAILABLE;
      await bestEffort(
        "post paired phone result",
        rpc("devices/result", {
          deviceToken: paired.token,
          invocationId: item.invocationId,
          result,
        }),
      );
    }
  }
}

let running: Promise<void> | undefined;
let again = false;

/**
 * Claims and answers whatever the server holds for this phone. A signal that arrives during a pull
 * runs one more, so work queued after the claim is not left waiting for the next signal.
 */
export function pullDeviceWork(): Promise<void> {
  if (running) {
    again = true;
    return running;
  }
  running = (async () => {
    do {
      again = false;
      await bestEffort("answer paired phone work", drain());
    } while (again);
  })().finally(() => {
    running = undefined;
  });
  return running;
}

/** Answers this phone's work while signed in. Mounted once for the whole app. */
export function useDeviceRuntime(): void {
  const signedIn = usePathname() !== "/sign-in";
  const token = useSyncExternalStore(subscribePhoneCredential, phoneCredentialToken);
  const enabled = appUsageSupported && signedIn && token !== null;
  useSpaceChanges("deviceWork", pullDeviceWork, enabled);
  // The stream may already be open, so its opening signal came before this phone was paired.
  useEffect(() => {
    if (enabled) void pullDeviceWork();
  }, [enabled]);
}
