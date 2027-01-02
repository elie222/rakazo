import type { SpaceChangeKind } from "@rakazo/contracts";
import { affectsAvatarGeneration, CAPABILITY_READ_PATHS } from "@rakazo/contracts";
import {
  abortableDelay,
  createListeners,
  isRetryableError,
  reconnectDelayMs,
  retryDelayMs,
  signalSpaceAvailabilityChange,
} from "@rakazo/core";
import { notificationResumeState } from "@rakazo/core/query";
import { useEffect, useRef } from "react";
import { computerUpdates } from "../computers/computer-updates";
import { invalidateWatchChat } from "../notifications/watch-chat";
import { refreshPagesFromSignal } from "../pages/pages";
import { useAppForeground } from "../platform/app-foreground";
import { queryClient, refreshRpcQueries, refreshRpcQueriesAfterInFlight } from "../query/query";
import { refreshOrganizationReads, refreshOrganizationUnread } from "../spaces/organizations";
import { currentApiBase, selectedSpaceId, subscribeSpaceSelection } from "./api";
import { subscribeRosterSignals } from "./api-live";
import { currentSessionGeneration, subscribeSessionGeneration } from "./session";

// One stream for the whole app, open while any screen holds it.
const rosterListeners = createListeners();
function refreshCapabilities() {
  for (const path of CAPABILITY_READ_PATHS) void refreshRpcQueriesAfterInFlight(path);
}

const spaceChangeListeners = createListeners<SpaceChangeKind>();
let holders = 0;
let close: (() => void) | undefined;
let attempt = 0;
let resumeIdentity = "";
const resume: {
  cursor: string;
  telemetry?: { attempt: number; reason?: ReturnType<typeof notificationResumeState>["reason"] };
} = { cursor: "" };

function currentIdentity(): string {
  try {
    const base = typeof currentApiBase === "function" ? currentApiBase() : "";
    const space = typeof selectedSpaceId === "function" ? (selectedSpaceId() ?? "") : "";
    const session = typeof currentSessionGeneration === "function" ? currentSessionGeneration() : 0;
    return `${base}\0${space}\0${session}`;
  } catch {
    return "";
  }
}

function resetResume(): void {
  resume.cursor = "";
  resume.telemetry = undefined;
  attempt = 0;
  resumeIdentity = currentIdentity();
}

/** The stream speaks for one session and Space, so either changing reopens it. */
function followIdentity(listener: () => void): () => void {
  const unfollowSpace = subscribeSpaceSelection(listener);
  const unfollowSession = subscribeSessionGeneration(listener);
  return () => {
    unfollowSpace();
    unfollowSession();
  };
}

async function follow(signal: AbortSignal) {
  let retry = 1_000;
  let reconnecting = false;
  // Keep the resume cursor across background→foreground pauses; reset if Space or session changed.
  if (currentIdentity() !== resumeIdentity) resetResume();
  while (!signal.aborted) {
    let failure: unknown;
    let opened = false;
    const connection = new AbortController();
    const abort = () => connection.abort();
    signal.addEventListener("abort", abort);
    const unfollowIdentity = followIdentity(() => {
      resetResume();
      abort();
    });
    try {
      const state = notificationResumeState(queryClient, resume.cursor, attempt++);
      resume.cursor = state.cursor;
      resume.telemetry = {
        attempt: state.attempt,
        ...(state.reason ? { reason: state.reason } : {}),
      };
      await subscribeRosterSignals(
        (chatOnly) => {
          if (connection.signal.aborted) return;
          const opening = !opened && !reconnecting && !chatOnly;
          opened = true;
          // Mount and foreground already read the roster; only later changes and reconnects re-read.
          if (opening) return;
          void refreshOrganizationUnread();
          if (!chatOnly) void refreshRpcQueriesAfterInFlight("spaces/members/list");
          invalidateWatchChat("roster");
          // Each reconnect opens with a signal so it catches up on what it missed.
          rosterListeners.emit();
        },
        connection.signal,
        (kind) => {
          if (connection.signal.aborted) return;
          if (affectsAvatarGeneration(kind))
            void refreshRpcQueriesAfterInFlight("botAvatars/generation");
          if (kind === "capabilities") refreshCapabilities();
          if (kind === "browserRouting") void refreshRpcQueries("spaceSettings/browser");
          if (kind === "runs") {
            invalidateWatchChat();
            void refreshRpcQueries("mail/threads");
            void refreshRpcQueries("dashboard/list");
          }
          if (kind === "memory") {
            void refreshRpcQueries("memory/list");
            void refreshRpcQueries("memory/budget");
            void refreshRpcQueries("memory/suggestions");
          }
          if (kind === "preferences") {
            void refreshRpcQueries("me");
            void refreshRpcQueries("approvalRules/list");
            void refreshRpcQueries("approvalRules/effective");
            void refreshRpcQueries("autoReview/get");
            void refreshRpcQueries("spaceSettings/overrides");
            void refreshRpcQueries("models/organizationConnections/available");
            void refreshRpcQueries("models/credentials");
            void refreshRpcQueries("models/list");
          }
          if (kind === "integrationInventory") void refreshRpcQueries("organizations/integrations");
          if (kind === "integrations") {
            void refreshRpcQueries("connections/catalog");
            void refreshRpcQueries("connections/list");
            void refreshRpcQueries("connections/tools");
          }
          if (kind === "vault") {
            void refreshRpcQueries("vault/list");
            void refreshRpcQueries("credentialProviders/status");
            void refreshRpcQueries("credentialProviders/logins");
          }
          if (kind === "deploymentModel") {
            void refreshRpcQueries("me");
            void refreshRpcQueries("models/role");
            void refreshRpcQueries("models/list");
          }
          if (kind === "pins") {
            void refreshRpcQueries("pins/list");
            void refreshRpcQueries("collections/list");
            void refreshRpcQueries("collections/get");
          }
          if (kind === "pages") {
            refreshPagesFromSignal();
            void refreshRpcQueries("pins/list");
            void refreshRpcQueries("pages/chatPins");
          }
          if (kind === "collections") {
            void refreshRpcQueries("collections/list");
            void refreshRpcQueries("collections/get");
            void refreshRpcQueries("collections/records/list");
            void refreshRpcQueries("calendar/range");
            void refreshRpcQueries("pins/list");
          }
          if (kind === "mail") {
            void refreshRpcQueries("bots/emailAddress");
            void refreshRpcQueries("bots/emailAddresses");
            void refreshRpcQueries("mail/mailboxes");
            void refreshRpcQueries("mail/threads");
            void refreshRpcQueries("mail/thread");
            void refreshRpcQueries("mail/labels/list");
          }
          if (kind === "routines" || kind === "meetings" || kind === "meetingCalendar") {
            void refreshRpcQueries("calendar/range");
          }
          if (kind === "computerUpdates") computerUpdates.signalled();
          else spaceChangeListeners.emit(kind);
        },
        () => {
          if (connection.signal.aborted) return;
          signalSpaceAvailabilityChange();
          rosterListeners.emit();
          void refreshOrganizationReads();
          void refreshRpcQueriesAfterInFlight("spaces/members/list");
          refreshCapabilities();
        },
        resume,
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
    reconnecting = true;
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
 * signal, including the one each reconnect opens with.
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
    return rosterListeners.subscribe(listener);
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
  options?: { onForeground?: boolean },
): void {
  const onForeground = options?.onForeground ?? true;
  useLiveStream(enabled);
  const foreground = useAppForeground();
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  useEffect(() => {
    if (!enabled) return;
    const listener = (changed: SpaceChangeKind) => {
      if (changed === kind) void onChangeRef.current();
    };
    return spaceChangeListeners.subscribe(listener);
  }, [kind, enabled]);
  const wasForeground = useRef(foreground);
  useEffect(() => {
    // A server that sends no signals for this kind still gets read when the app comes back.
    if (enabled && onForeground && foreground && !wasForeground.current) void onChangeRef.current();
    wasForeground.current = foreground;
  }, [enabled, onForeground, foreground]);
}
