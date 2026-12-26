import type { DeviceWork } from "@rakazo/contracts";
import { APP_USAGE_TODAY, DeviceActions } from "@rakazo/contracts";
import { createRefreshCoalescer } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { usePathname } from "expo-router";
import { useEffect, useRef, useSyncExternalStore } from "react";
import { AppState } from "react-native";
import { captureApiRequestContext, rpc } from "../api/api";
import { useSpaceChanges } from "../api/roster-signals";
import {
  currentReadySessionGeneration,
  currentSessionGeneration,
  subscribeSessionGeneration,
} from "../api/session";
import { useAppActive } from "../platform/app-foreground";
import {
  appUsageSupported,
  observeUsageSupport,
  readTodayUsage,
  readUsageWithAccess,
} from "./app-usage";
import {
  loadPhoneCredential,
  phoneCredentialToken,
  subscribePhoneCredential,
} from "./paired-phone";

const UNAVAILABLE = { result: { status: "unavailable" } } as const;

async function reportPhoneCapability(deviceToken: string, generation: number, signal: AbortSignal) {
  const current = () =>
    !signal.aborted &&
    AppState.currentState === "active" &&
    currentSessionGeneration() === generation &&
    phoneCredentialToken() === deviceToken;
  if (!current()) return;
  const requestContext = await captureApiRequestContext();
  const options = { requestContext, signal };
  // One fresh probe on a revision conflict. An old server returns no revision.
  let attempted: string | null | undefined;
  for (let attempt = 0; attempt < 2 && current(); attempt++) {
    const { paired, capabilityObservedAt } = await rpc("devices/phone", { deviceToken }, options);
    if (
      !current() ||
      !paired ||
      capabilityObservedAt === undefined ||
      capabilityObservedAt === attempted
    )
      return;
    const support = observeUsageSupport();
    if (!support) return;
    const observedAt = new Date().toISOString();
    if (capabilityObservedAt && observedAt <= capabilityObservedAt) return;
    const result = await rpc(
      "devices/reportCapability",
      {
        deviceToken,
        previousObservedAt: capabilityObservedAt,
        capability: {
          actionId: APP_USAGE_TODAY,
          actionVersion: DeviceActions[APP_USAGE_TODAY].version,
          support,
          observedAt,
        },
      },
      options,
    );
    if (result.accepted) return true;
    attempted = capabilityObservedAt;
  }
}

async function perform(work: DeviceWork) {
  const deadline = Date.parse(work.deadline);
  if (!Number.isFinite(deadline) || Date.now() >= deadline) return null;
  const action = DeviceActions[APP_USAGE_TODAY];
  if (work.action !== APP_USAGE_TODAY || work.actionVersion !== action.version) return UNAVAILABLE;
  const input = action.input.safeParse(work.input);
  if (!input.success) return UNAVAILABLE;
  const { app } = input.data;
  const reading = await readUsageWithAccess(app);
  if (reading) return reading;
  if (Date.now() >= deadline) return null;
  return { result: await readTodayUsage(app) };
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
      const answer = await bestEffort("perform paired phone work", perform(item));
      // Leave expired work to the server. A failed read still gets an unavailable result.
      if (answer === null) continue;
      await bestEffort(
        "post paired phone result",
        rpc("devices/result", {
          deviceToken: paired.token,
          invocationId: item.invocationId,
          ...(answer ?? UNAVAILABLE),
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
  const generation = useSyncExternalStore(
    subscribeSessionGeneration,
    currentReadySessionGeneration,
  );
  const enabled = appUsageSupported && signedIn && token !== null && active;
  const observation = useRef<ReturnType<typeof createRefreshCoalescer> | null>(null);
  useSpaceChanges(
    "deviceWork",
    () => {
      void pullDeviceWork();
      void observation.current?.invalidate();
    },
    enabled,
  );
  useEffect(() => {
    if (!enabled || !token) return;
    const controller = new AbortController();
    // A reconnect can signal deviceWork before an offline request fails. Keep one
    // catch-up until a report succeeds, then leave subsequent signals to work alone.
    const pending = createRefreshCoalescer(async () => {
      const accepted = await bestEffort(
        "report paired phone capability",
        reportPhoneCapability(token, generation, controller.signal),
      );
      if (accepted) pending.dispose();
    });
    observation.current = pending;
    void pending.invalidate();
    return () => {
      controller.abort();
      pending.dispose();
      observation.current = null;
    };
  }, [enabled, token, generation]);
  // Pairing, signing in or coming back on screen while the stream is already open.
  useEffect(() => {
    if (enabled) void pullDeviceWork();
  }, [enabled]);
}
