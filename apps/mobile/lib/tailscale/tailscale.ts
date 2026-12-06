import { bestEffort } from "@rakazo/logging/best-effort";
import type { EventSubscription } from "expo-modules-core";
import { requireOptionalNativeModule } from "expo-modules-core";
import { useSyncExternalStore } from "react";
import { Platform } from "react-native";
import { z } from "zod";
import { noteTailnetRouteChanged } from "./tailnet-route";

/**
 * Built-in Tailscale (iOS): the app joins the user's tailnet as its own device, and its
 * connections to `*.ts.net` servers go through that device while it runs.
 */
const TailscaleStatusSchema = z.object({
  state: z.enum(["unsupported", "off", "starting", "needsLogin", "needsApproval", "connected"]),
  deviceName: z.string().optional(),
  tailnet: z.string().optional(),
  address: z.string().optional(),
  // Whether the device sends Tailscale its diagnostic logs (logtail).
  logUpload: z.boolean().optional(),
  // Opened in the in-app browser only; never logged.
  loginUrl: z.string().optional(),
});
export type TailscaleStatus = z.infer<typeof TailscaleStatusSchema>;

const UNSUPPORTED: TailscaleStatus = { state: "unsupported" };

const native =
  Platform.OS === "ios"
    ? requireOptionalNativeModule<{
        getStatus(): unknown;
        start(): Promise<unknown>;
        stop(): Promise<unknown>;
        signOut(): Promise<unknown>;
        setLogUpload(on: boolean): Promise<unknown>;
        addListener(event: "onStatus", listener: (status: unknown) => void): EventSubscription;
      }>("RakazoTailscale")
    : null;

export function parseTailscaleStatus(value: unknown): TailscaleStatus {
  const parsed = TailscaleStatusSchema.safeParse(value);
  return parsed.success ? parsed.data : UNSUPPORTED;
}

let current: TailscaleStatus = native ? parseTailscaleStatus(native.getStatus()) : UNSUPPORTED;
const listeners = new Set<() => void>();
let nativeSubscription: EventSubscription | undefined;
let signInRequested = false;
let openLoginUrl: string | undefined;

function publish(next: TailscaleStatus) {
  current = next;
  // Signing in is done once the device connects or waits for the tailnet admin's approval.
  if ((next.state === "connected" || next.state === "needsApproval") && openLoginUrl) {
    openLoginUrl = undefined;
    void bestEffort(
      "close Tailscale sign-in",
      import("expo-web-browser").then((browser) => browser.dismissBrowser()),
    );
  }
  if (next.state !== "needsLogin" && next.state !== "starting") signInRequested = false;
  if (signInRequested && next.loginUrl && next.loginUrl !== openLoginUrl) {
    void openLogin(next.loginUrl);
  }
  for (const listener of listeners) listener();
}

export function subscribeTailscaleStatus(listener: () => void) {
  listeners.add(listener);
  nativeSubscription ??= native?.addListener("onStatus", (status) =>
    publish(parseTailscaleStatus(status)),
  );
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      nativeSubscription?.remove();
      nativeSubscription = undefined;
    }
  };
}

/**
 * Follows the device for the whole app, so the live stream hears when the server's way changes
 * (see `tailnet-route.ts`) even while no Tailscale screen is open.
 */
export function watchTailnetRoute(): () => void {
  let connected = current.state === "connected";
  return subscribeTailscaleStatus(() => {
    const now = current.state === "connected";
    if (now === connected) return;
    connected = now;
    noteTailnetRouteChanged();
  });
}

export function useTailscaleStatus(): TailscaleStatus {
  return useSyncExternalStore(subscribeTailscaleStatus, () => current);
}

/** Re-reads the device's status, e.g. when a screen showing it opens or the app returns. */
export function refreshTailscaleStatus() {
  if (native) publish(parseTailscaleStatus(native.getStatus()));
}

async function openLogin(url: string) {
  openLoginUrl = url;
  await bestEffort(
    "open Tailscale sign-in",
    import("expo-web-browser").then((browser) => browser.openBrowserAsync(url)),
  );
  // Closed by the user or by `publish` once signed in; tapping Sign in opens it again.
  if (openLoginUrl === url) openLoginUrl = undefined;
  signInRequested = false;
}

/** Turns built-in Tailscale on and opens Tailscale's sign-in page when the device needs it. */
export async function startTailscale() {
  if (!native) return;
  signInRequested = true;
  publish(parseTailscaleStatus(await native.start()));
}

/** Opens Tailscale's sign-in page again after the user closed it. */
export function signInToTailscale() {
  if (current.loginUrl) void openLogin(current.loginUrl);
}

/** Turns the device off; it stays signed in for next time. */
export async function stopTailscale() {
  if (!native) return;
  signInRequested = false;
  publish(parseTailscaleStatus(await native.stop()));
}

/** Logs the device out of the tailnet and deletes its keys from the phone. */
export async function signOutOfTailscale() {
  if (!native) return;
  signInRequested = false;
  publish(parseTailscaleStatus(await native.signOut()));
}

/** Turns sending diagnostic logs to Tailscale on or off; a running device restarts. */
export async function setTailscaleLogUpload(on: boolean) {
  if (!native) return;
  publish(parseTailscaleStatus(await native.setLogUpload(on)));
}
