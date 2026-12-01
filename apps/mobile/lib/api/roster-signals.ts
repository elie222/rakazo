import type { SpaceChangeKind } from "@rakazo/contracts";
import { CAPABILITY_READ_PATHS } from "@rakazo/contracts";
import { abortableDelay, isRetryableError, reconnectDelayMs, retryDelayMs } from "@rakazo/core";
import { useEffect, useRef } from "react";
import { computerUpdates } from "../computers/computer-updates";
import { invalidateWatchChat } from "../notifications/watch-chat";
import { useAppForeground } from "../platform/app-foreground";
import { refreshRpcQueries } from "../query/query";
import { refreshOrganizationReads } from "../spaces/organizations";
import { subscribeSpaceSelection } from "./api";
import type { OpenAndroidWorkStream } from "./api-live";
import { subscribeRosterSignals } from "./api-live";
import { subscribeSessionGeneration } from "./session";

// One stream for the whole app, open while any screen holds it.
const rosterListeners = new Set<() => void>();
function refreshCapabilities() {
  for (const path of CAPABILITY_READ_PATHS) void refreshRpcQueries(path);
}

const spaceChangeListeners = new Set<(kind: SpaceChangeKind) => void>();
let androidWork: OpenAndroidWorkStream | undefined;
const bindingListeners = new Set<() => void>();

/** Rebind the existing subscription when this app has loaded another paired identity. */
export function bindAndroidWorkStream(open: OpenAndroidWorkStream): () => void {
  androidWork = open;
  for (const listener of bindingListeners) listener();
  const release = hold();
  return () => {
    release();
    if (androidWork !== open) return;
    androidWork = undefined;
    for (const listener of bindingListeners) listener();
  };
}

const openedListeners = new Set<() => void>();

export function subscribeRosterOpened(listener: () => void) {
  openedListeners.add(listener);
  return () => {
    openedListeners.delete(listener);
  };
}

let holders = 0;
let close: (() => void) | undefined;

/** The stream speaks for one session and Space, so either changing reopens it. */
function followIdentity(listener: () => void): () => void {
  bindingListeners.add(listener);
  const unfollowSpace = subscribeSpaceSelection(listener);
  const unfollowSession = subscribeSessionGeneration(listener);
  return () => {
    bindingListeners.delete(listener);
    unfollowSpace();
    unfollowSession();
  };
}

async function follow(signal: AbortSignal) {
  let retry = 1_000;
  while (!signal.aborted) {
    let failure: unknown;
    let opened = false;
    const connection = new AbortController();
    const abort = () => connection.abort();
    signal.addEventListener("abort", abort);
    const unfollowIdentity = followIdentity(abort);
    try {
      await subscribeRosterSignals(
        () => {
          if (connection.signal.aborted) return;
          if (!opened) {
            opened = true;
            for (const listener of openedListeners) listener();
          }
          refreshCapabilities();
          invalidateWatchChat("roster");
          // Each connection opens with a signal, so a reconnect catches up on what it missed.
          for (const listener of rosterListeners) listener();
        },
        connection.signal,
        (kind) => {
          if (connection.signal.aborted) return;
          if (kind === "capabilities") refreshCapabilities();
          if (kind === "runs") invalidateWatchChat();
          if (kind === "preferences") {
            void refreshRpcQueries("me");
            void refreshRpcQueries("approvalRules/list");
            void refreshRpcQueries("approvalRules/effective");
            void refreshRpcQueries("autoReview/get");
            void refreshRpcQueries("spaceSettings/overrides");
            void refreshRpcQueries("models/organizationConnections/available");
          }
          if (kind === "integrations") {
            void refreshRpcQueries("connections/catalog");
            void refreshRpcQueries("connections/list");
            void refreshRpcQueries("connections/tools");
          }
          if (kind === "deploymentModel") {
            void refreshRpcQueries("me");
            void refreshRpcQueries("models/role");
            void refreshRpcQueries("models/list");
          }
          if (kind === "computerUpdates") computerUpdates.signalled();
          else for (const listener of spaceChangeListeners) listener(kind);
        },
        () => {
          if (!connection.signal.aborted) void refreshOrganizationReads();
        },
        androidWork,
      );
    } catch (error) {
      failure = error;
    }
    const refused = failure !== undefined && !isRetryableError(failure);
    // The server wait still applies if the identity changed before the rejection resumed here.
    const waitSignal = !refused && retryDelayMs(failure, 0) > 0 ? signal : connection.signal;
    if (!waitSignal.aborted) {
      if (refused) {
        // A refusal lasts until the identity changes or the last foreground holder leaves.
        await new Promise<void>((resolve) => {
          connection.signal.addEventListener("abort", () => resolve(), { once: true });
        });
      } else {
        if (opened) retry = 1_000;
        await abortableDelay(
          opened ? reconnectDelayMs(failure) : retryDelayMs(failure, retry),
          waitSignal,
        );
        retry = Math.min(retry * 2, 30_000);
      }
    }
    unfollowIdentity();
    signal.removeEventListener("abort", abort);
    if (connection.signal.aborted) retry = 1_000;
  }
}

function hold(): () => void {
  if (holders++ === 0) {
    const controller = new AbortController();
    void follow(controller.signal);
    close = () => controller.abort();
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--holders > 0) return;
    close?.();
    close = undefined;
  };
}

/** Keeps the server's live stream open while enabled and in the foreground. */
export function useLiveStream(enabled: boolean): void {
  const foreground = useAppForeground();
  useEffect(() => (enabled && foreground ? hold() : undefined), [enabled, foreground]);
}

/**
 * Runs `read` while enabled: once when enabled or back in the foreground, then on each roster
 * signal, including the one each (re)connection opens with: a change made before the stream
 * subscribed reaches the app only through that opening signal.
 */
export function useRosterSignals(read: () => unknown, enabled: boolean): void {
  useLiveStream(enabled);
  const foreground = useAppForeground();
  const readRef = useRef(read);
  readRef.current = read;
  useEffect(() => {
    if (!enabled || !foreground) return;
    const listener = () => void readRef.current();
    listener();
    rosterListeners.add(listener);
    return () => {
      rosterListeners.delete(listener);
    };
  }, [enabled, foreground]);
}

/**
 * Runs `onChange` while enabled whenever what `kind` covers may have changed: on each signal,
 * including the one every (re)connect sends, and when the app returns to the foreground.
 */
export function useSpaceChanges(
  kind: Exclude<SpaceChangeKind, "computerUpdates">,
  onChange: () => unknown,
  enabled: boolean,
): void {
  useLiveStream(enabled);
  const foreground = useAppForeground();
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  useEffect(() => {
    if (!enabled) return;
    const listener = (changed: SpaceChangeKind) => {
      if (changed === kind) void onChangeRef.current();
    };
    spaceChangeListeners.add(listener);
    return () => {
      spaceChangeListeners.delete(listener);
    };
  }, [kind, enabled]);
  const wasForeground = useRef(foreground);
  useEffect(() => {
    // A server that sends no signals for this kind still gets read when the app comes back.
    if (enabled && foreground && !wasForeground.current) void onChangeRef.current();
    wasForeground.current = foreground;
  }, [enabled, foreground]);
}
