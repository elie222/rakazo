import type { DeviceWork } from "@rakazo/contracts";
import { APP_USAGE_TODAY, DeviceActions } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging/best-effort";
import { usePathname } from "expo-router";
import { useEffect, useSyncExternalStore } from "react";
import { AppState } from "react-native";
import { rpc } from "../api/api";
import { useSpaceChanges } from "../api/roster-signals";
import { useAppActive } from "../platform/app-foreground";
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
      // A sign-out or account switch mid-batch leaves the rest to expire unread.
      if ((await loadPhoneCredential())?.token !== paired.token) return;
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
  if (AppState.currentState !== "active") return Promise.resolve();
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

const inactive = () => () => undefined;

/** Answers this phone's work while signed in. Mounted once for the whole app. */
export function useDeviceRuntime(ready: boolean): void {
  const signedIn = usePathname() !== "/sign-in";
  // The first phone read reconciles saved pairings against the restored server and login.
  const active = useAppActive() && ready;
  // Subscribing again retries an unconfirmed pairing even if the server stayed reachable.
  const token = useSyncExternalStore(
    active ? subscribePhoneCredential : inactive,
    phoneCredentialToken,
  );
  const enabled = appUsageSupported && signedIn && token !== null && active;
  // Each (re)connect signals every kind once, so a reconnect also pulls.
  useSpaceChanges("deviceWork", pullDeviceWork, enabled);
  // Pairing, signing in or coming back on screen while the stream is already open.
  useEffect(() => {
    if (enabled) void pullDeviceWork();
  }, [enabled]);
}
