import { bestEffort } from "@autobots/logging/best-effort";
import { requireOptionalNativeModule } from "expo-modules-core";
import { AppState, Platform } from "react-native";
import { captureApiRequestContext, rpc } from "../api/api";
import { serverHeaders } from "../api/server-headers";
import {
  currentReadySessionGeneration,
  currentSessionGeneration,
  snapshotSessionToken,
  subscribeSessionGeneration,
} from "../api/session";

type NativeWorkActivities = {
  startWorkActivity(
    title: string,
    spaceId: string,
    botId: string | null,
    groupId: string | null,
  ): Promise<void>;
  refreshWorkActivity(): Promise<void>;
  /** Keeps the session where cards started in the background can reach the server. */
  configureSession?(base: string, headers: Record<string, string>): Promise<void>;
  clearSession?(): Promise<void>;
  endWorkActivity(): Promise<void>;
  /** Ends the card unless a request newer than this one asked whether it is followed. Missing on
   * app builds from before it, which also send no request number. */
  endUnfollowedWorkActivity?(request: number): Promise<void>;
  addListener(
    name: "onWorkActivityToken",
    callback: (event: { token: string; request?: number }) => void,
  ): { remove(): void };
  addListener(
    name: "onWorkActivityStartToken",
    callback: (event: { token: string }) => void,
  ): { remove(): void };
};

const native =
  Platform.OS === "ios"
    ? requireOptionalNativeModule<NativeWorkActivities>("AutobotsNotifications")
    : null;
const activities = native?.startWorkActivity ? native : null;

async function saveNativeSession(card: NativeWorkActivities) {
  const generation = currentSessionGeneration();
  const context = await captureApiRequestContext(null);
  if (generation !== currentSessionGeneration()) return;
  if (!context.headers.authorization) return card.clearSession?.();
  return card.configureSession?.(context.apiBase, {
    ...serverHeaders(context.apiBase),
    ...context.headers,
  });
}

/**
 * Keeps the card in step for the app's lifetime: hands its token to the server, re-checks it on
 * launch and whenever the app opens, and ends it on sign-out. Also hands over the phone's token
 * for starting cards, so work begun from another device shows here too.
 */
export function startWorkActivities(): () => void {
  if (!activities) return () => undefined;
  const card = activities;
  // The token arrives after the card starts, again whenever iOS changes it, and on each refresh,
  // so the server can say the work the card shows has ended.
  const tokens = card.addListener("onWorkActivityToken", ({ token, request }) => {
    const generation = currentSessionGeneration();
    rpc("notifications/followWorkActivity", { token })
      .then(({ following }) => {
        // A reply for an account signed out since speaks for no card shown now.
        if (generation !== currentSessionGeneration()) return;
        // Nothing would update it: no bot is at work or this server cannot reach the phone. The
        // native side skips an answer a newer request has overtaken, from here or the background.
        if (following) return;
        if (request !== undefined && card.endUnfollowedWorkActivity) {
          return card.endUnfollowedWorkActivity(request);
        }
        return card.endWorkActivity();
      })
      // An unanswered request proves nothing; the next open asks again.
      .catch(() => undefined);
  });
  // The phone's token for starting cards, on each refresh and whenever iOS changes it.
  const starts = card.addListener("onWorkActivityStartToken", ({ token }) => {
    rpc("notifications/registerWorkActivityStarts", { token }).catch(() => undefined);
  });
  const refresh = () => {
    void bestEffort("save the session for background work cards", saveNativeSession(card));
    void card.refreshWorkActivity().catch(() => undefined);
  };
  const opens = AppState.addEventListener("change", (state) => {
    if (state === "active") refresh();
  });
  // Signed out: the card shows the last account's bots. Only a finished change counts; one still
  // landing, or a keychain read that failed, says nothing about the account.
  const sessions = subscribeSessionGeneration(() => {
    const generation = currentSessionGeneration();
    if (currentReadySessionGeneration() !== generation) return;
    void snapshotSessionToken().then((session) => {
      if (generation !== currentSessionGeneration()) return;
      if (session.ok && !session.value) return card.endWorkActivity();
      // Signed in: the new session follows the card and starts this phone's next ones.
      if (session.ok) refresh();
    });
  });
  refresh();
  return () => {
    tokens.remove();
    starts.remove();
    opens.remove();
    sessions();
  };
}

/**
 * Shows the user's bots at work on the Lock Screen and in the Dynamic Island, starting with the
 * one just sent a message. iOS hides it while the app is open. Check server support first:
 * a card cannot be followed until iOS supplies its token, after it has already appeared.
 */
export function startWorkActivity(input: {
  title: string;
  spaceId: string;
  target: { botId: string } | { groupId: string };
}): void {
  if (!activities) return;
  const { botId = null, groupId = null } = input.target as { botId?: string; groupId?: string };
  const generation = currentSessionGeneration();
  void rpc("notifications/followWorkActivity", {})
    .then(({ following }) => {
      if (!following || generation !== currentSessionGeneration()) return;
      return activities.startWorkActivity(input.title, input.spaceId, botId, groupId);
    })
    // An older server without the preflight, or an unreachable one, cannot confirm support.
    .catch(() => undefined);
}
