import type {
  CalendarResponse,
  NativeCalendarRequest,
  RakazoDesktopMacAppRequest,
} from "@rakazo/contracts";
import { isCalendarOperation, NativeDeviceApp, nativeDeviceApp } from "@rakazo/contracts";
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
export function macAppsDeviceKey(): string | undefined {
  if (!desktopBridge()?.macApps) return undefined;
  deviceKey ??= crypto.randomUUID();
  return deviceKey;
}

/** Only a send the person makes while looking at the app may hand bots this Mac's apps. */
export function foregroundMacAppsDeviceKey(): string | undefined {
  return document.visibilityState === "visible" ? macAppsDeviceKey() : undefined;
}

/** The Mac apps beyond Calendar that a send from the open app lets bots ask for. */
export function foregroundMacApps(): NativeDeviceApp[] | undefined {
  if (!foregroundMacAppsDeviceKey()) return undefined;
  // A newer desktop build can list apps this server doesn't know, which its send would refuse.
  return desktopBridge()?.macApps?.apps?.flatMap((app) => {
    const known = NativeDeviceApp.safeParse(app);
    return known.success ? [known.data] : [];
  });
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
  if (isCalendarOperation(operation)) return { kind: "calendar", operation };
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
  const current = () => !signal.aborted && document.visibilityState === "visible";
  // Each request's budget runs from before the read, so this clock never extends the server's.
  const readAt = performance.now();
  const pending = await rpc.threads.nativeCalendarPending({ botId, deviceKey: key }, { signal });
  for (const request of pending) {
    const live = () => current() && performance.now() - readAt < request.remainingMs;
    if (!live()) continue;
    const ids = {
      id: request.id,
      runId: request.runId,
      threadId: request.threadId,
      deviceKey: key,
    };
    const prepared = await macApps.prepare(macAppRequest(request));
    if (!live()) continue;
    // Confirmed first: the server hands out the single claim only while the run and this app
    // still match, so a lost answer cannot replay a write.
    const claimedAt = performance.now();
    // Not aborted: a claim the server took must still be answered, or a write reads as uncertain.
    const claimed = await rpc.threads.nativeCalendarClaim(ids);
    if (!claimed) continue;
    let response: CalendarResponse;
    if (!current() || performance.now() - claimedAt >= claimed.remainingMs)
      response = { status: "unavailable" };
    else if ("ticket" in prepared) response = await macApps.perform(prepared.ticket);
    else response = prepared;
    await rpc.threads.nativeCalendarResult({ ...ids, response });
  }
}
