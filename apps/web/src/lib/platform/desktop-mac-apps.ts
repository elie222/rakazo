import { MAC_DEVICE_PREFIX } from "@rakazo/contracts";
import { newClientId } from "@rakazo/core";
import { useEffect, useRef } from "react";
import type { RpcClient } from "../query/rpc";
import { useEventListener } from "../use-event-listener";
import { desktopBridge } from "./desktop";
import { reportClientError } from "./monitoring";
import { importChunk } from "./preload-recovery";

let deviceKey: string | undefined;

/**
 * This page's proof that it is the desktop app a message was sent from. Kept in memory for the
 * page's life and never sent anywhere but this app's own requests.
 */
function macAppsDeviceKey(): string | undefined {
  if (
    !globalThis.isSecureContext ||
    !desktopBridge()?.macApps ||
    !globalThis.crypto?.getRandomValues
  )
    return undefined;
  deviceKey ??= MAC_DEVICE_PREFIX + newClientId();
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
 * Answers the open bot's requests for this Mac's apps: read them, confirm on the Mac, claim each
 * once from the server, run it, and report the result. One pass at a time; a signal during a pass
 * runs one more.
 */
export function useDesktopMacApps(
  rpc: RpcClient,
  spaceId: string | null,
  botId: string | undefined,
) {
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
    void serve(rpc, spaceId, botId, controller.signal)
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
  }, [enabled, botId, rpc, spaceId]);
  useEventListener(enabled ? signals : null, "signal", () => read.current());
  useEventListener(enabled ? window : null, "focus", () => read.current());
  useEventListener(enabled ? document : null, "visibilitychange", () => read.current());
}

async function serve(rpc: RpcClient, spaceId: string | null, botId: string, signal: AbortSignal) {
  const key = macAppsDeviceKey();
  if (!key) return;
  const { serveMacApps } = await importChunk(() => import("./serve-mac-apps"));
  return serveMacApps(rpc, spaceId, botId, key, signal, () =>
    reportClientError(new Error("Mac app request failed"), "rpc.transport"),
  );
}
