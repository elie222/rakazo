import type { NativeCalendarRequest, RakazoDesktopMacAppRequest } from "@rakazo/contracts";
import {
  isCalendarOperation,
  isReminderOperation,
  MAC_DEVICE_PREFIX,
  nativeDeviceApp,
} from "@rakazo/contracts";
import { serveNativeRequests } from "@rakazo/core";
import { useEffect, useRef } from "react";
import type { RpcClient } from "../query/rpc";
import { useEventListener } from "../use-event-listener";
import { desktopBridge } from "./desktop";
import { reportClientError } from "./monitoring";

let deviceKey: string | undefined;

/**
 * This page's proof that it is the desktop app a message was sent from. Kept in memory for the
 * page's life and never sent anywhere but this app's own requests.
 */
function macAppsDeviceKey(): string | undefined {
  if (!desktopBridge()?.macApps) return undefined;
  deviceKey ??= MAC_DEVICE_PREFIX + crypto.randomUUID();
  return deviceKey;
}

/** Only a send the person makes while looking at the app may hand bots this Mac's apps. */
export function foregroundMacAppsDeviceKey(): string | undefined {
  return document.visibilityState === "visible" ? macAppsDeviceKey() : undefined;
}

const signals = new EventTarget();

/** The server's signal that a bot asked this app for something. */
export function macAppsSignalled() {
  signals.dispatchEvent(new Event("signal"));
}

/**
 * Which handler in the desktop app answers a server request. Every Mac app shares the one device
 * request, whose operation is keyed by `action`; an app picks its kind here by its actions.
 */
export function macAppRequest({ operation }: NativeCalendarRequest): RakazoDesktopMacAppRequest {
  if (isCalendarOperation(operation)) {
    if (isReminderOperation(operation)) return { kind: "reminders", operation };
    return { kind: "calendar", operation };
  }
  return { kind: nativeDeviceApp(operation), operation } as RakazoDesktopMacAppRequest;
}

/**
 * Answers the open bot's requests for this Mac's apps: read them, confirm on the Mac, claim each
 * once from the server, run it, and report the result. One pass at a time; a signal during a pass
 * runs one more.
 */
export function useDesktopMacApps(rpc: RpcClient, botId: string | undefined) {
  const enabled = Boolean(botId && macAppsDeviceKey());
  const state = useRef<{ running: boolean; again: boolean; controller?: AbortController }>({
    running: false,
    again: false,
  });
  const read = useRef<() => void>(() => {});
  read.current = () => {
    const current = state.current;
    const controller = current.controller;
    if (!enabled || !botId || !controller || document.visibilityState !== "visible") return;
    if (current.running) {
      current.again = true;
      return;
    }
    current.running = true;
    void serve(rpc, botId, controller.signal)
      .catch((error: unknown) => {
        if (!controller.signal.aborted) reportClientError(error, "rpc.transport");
      })
      .finally(() => {
        current.running = false;
        if (current.again) {
          current.again = false;
          read.current();
        }
      });
  };
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    state.current.controller = controller;
    read.current();
    return () => {
      controller.abort();
      state.current.controller = undefined;
    };
  }, [enabled, botId, rpc]);
  useEventListener(enabled ? signals : null, "signal", () => read.current());
  useEventListener(enabled ? window : null, "focus", () => read.current());
  useEventListener(enabled ? document : null, "visibilitychange", () => read.current());
}

async function serve(rpc: RpcClient, botId: string, signal: AbortSignal) {
  const macApps = desktopBridge()?.macApps;
  const key = macAppsDeviceKey();
  if (!macApps || !key) return;
  const current = () =>
    !signal.aborted && document.visibilityState === "visible" && document.hasFocus();
  return serveNativeRequests({
    deviceKey: key,
    current,
    pending: () => rpc.threads.nativeCalendarPending({ botId, deviceKey: key }, { signal }),
    prepare: async (request) => {
      const prepared = await macApps.prepare(macAppRequest(request));
      if ("ticket" in prepared) return { perform: () => macApps.perform(prepared.ticket) };
      return prepared;
    },
    claim: (ids) => rpc.threads.nativeCalendarClaim(ids),
    report: (input) => rpc.threads.nativeCalendarResult(input),
    failed: () => reportClientError(new Error("Mac app request failed"), "rpc.transport"),
  });
}
