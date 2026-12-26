import type { RpcOutput } from "@rakazo/contracts";
import {
  abortableDelay,
  createRefreshCoalescer,
  isRetryableError,
  reconnectDelayMs,
  retryDelayMs,
} from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { requireOptionalNativeModule } from "expo-modules-core";
import { AppState, Platform } from "react-native";
import { captureApiRequestContext, rpc, subscribeSpaceSelection } from "../api/api";
import { subscribeRosterSignals, subscribeThread } from "../api/api-live";
import {
  currentReadySessionGeneration,
  currentSessionGeneration,
  snapshotSessionToken,
  subscribeSessionGeneration,
} from "../api/session";

type WorkActivityState = RpcOutput<"notifications/workActivity">;
type WorkActivityRow = WorkActivityState["rows"][number];

type NativeWorkActivities = {
  startWorkActivity(
    title: string,
    spaceId: string,
    botId: string | null,
    groupId: string | null,
  ): Promise<void>;
  /** Missing on app builds that cannot draw a card the server does not follow. */
  startLocalWorkActivity?(
    title: string,
    spaceId: string,
    botId: string | null,
    groupId: string | null,
  ): Promise<void>;
  updateWorkActivity?(count: number, waiting: number, rows: WorkActivityRow[]): Promise<void>;
  refreshWorkActivity(): Promise<boolean>;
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
    ? requireOptionalNativeModule<NativeWorkActivities>("RakazoNotifications")
    : null;
const activities = native?.startWorkActivity ? native : null;

let localFollow: AbortController | undefined;
const threadFollows = new Map<string, AbortController>();
/** Bumped when a local card starts, so an older read cannot end the new card. */
let localCard = 0;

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
    void bestEffort(
      "follow work activity",
      rpc("notifications/followWorkActivity", { token }).then(({ following }) => {
        // A reply for an account signed out since speaks for no card shown now.
        if (generation !== currentSessionGeneration()) return;
        // Nothing would update it: no bot is at work or this server cannot reach the phone. The
        // native side skips an answer a newer request has overtaken, from here or the background.
        if (following) return;
        if (request !== undefined && card.endUnfollowedWorkActivity) {
          return card.endUnfollowedWorkActivity(request);
        }
        return card.endWorkActivity();
      }),
    );
  });
  // The phone's token for starting cards, on each refresh and whenever iOS changes it.
  const starts = card.addListener("onWorkActivityStartToken", ({ token }) => {
    void bestEffort(
      "register work activity starts",
      rpc("notifications/registerWorkActivityStarts", { token }),
    );
  });
  const refresh = () => {
    void bestEffort(
      "refresh work activity",
      card.refreshWorkActivity().then((showing) => {
        if (showing) return reconcileLocalCard();
      }),
    );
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
      if (session.ok && !session.value) {
        stopLocalFollow();
        return card.endWorkActivity();
      }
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
    stopLocalFollow();
  };
}

/**
 * Shows the user's bots at work on the Lock Screen and in the Dynamic Island, starting with the
 * one just sent a message. iOS hides it while the app is open. Check server support first:
 * a card cannot be followed until iOS supplies its token, after it has already appeared.
 * When the server cannot push, start a local card and keep it current from the app.
 */
export function startWorkActivity(input: {
  title: string;
  spaceId: string;
  target: { botId: string } | { groupId: string };
}): void {
  if (!activities) return;
  const { botId = null, groupId = null } = input.target as { botId?: string; groupId?: string };
  const generation = currentSessionGeneration();
  void bestEffort(
    "start work activity",
    rpc("notifications/followWorkActivity", {}).then(({ following }) => {
      if (generation !== currentSessionGeneration()) return;
      if (following) {
        return activities.startWorkActivity(input.title, input.spaceId, botId, groupId);
      }
      return startLocalCard(input.title, input.spaceId, botId, groupId);
    }),
  );
}

async function startLocalCard(
  title: string,
  spaceId: string,
  botId: string | null,
  groupId: string | null,
) {
  if (!activities?.startLocalWorkActivity || !activities.updateWorkActivity) return;
  localCard += 1;
  await activities.startLocalWorkActivity(title, spaceId, botId, groupId);
  startLocalFollow();
  await sync.invalidate();
}

async function reconcileLocalCard() {
  if (!activities?.updateWorkActivity) return;
  const generation = currentSessionGeneration();
  const support = await bestEffort(
    "check work activity support",
    rpc("notifications/followWorkActivity", {}),
  );
  if (!support || generation !== currentSessionGeneration() || support.following) return;
  startLocalFollow();
  await bestEffort("sync local work activity", sync.invalidate());
}

const sync = createRefreshCoalescer(() => syncLocalCard());

async function syncLocalCard() {
  if (!activities?.updateWorkActivity) return;
  const generation = currentSessionGeneration();
  const card = localCard;
  const state = await rpc("notifications/workActivity");
  if (generation !== currentSessionGeneration() || card !== localCard) return;
  if (state.count === 0) {
    stopLocalFollow();
    await activities.endWorkActivity();
    return;
  }
  await activities.updateWorkActivity(state.count, state.waiting, state.rows);
  followRows(state.rows);
}

function startLocalFollow() {
  if (localFollow) return;
  const controller = new AbortController();
  localFollow = controller;
  void followLocalWork(controller.signal);
}

function stopLocalFollow() {
  localFollow?.abort();
  localFollow = undefined;
  for (const follow of threadFollows.values()) follow.abort();
  threadFollows.clear();
}

async function followLocalWork(signal: AbortSignal) {
  let retry = 1_000;
  while (!signal.aborted) {
    let failure: unknown;
    let opened = false;
    // The stream speaks for one session and Space, so either changing reopens it.
    const connection = new AbortController();
    const abort = () => connection.abort();
    signal.addEventListener("abort", abort);
    const unfollowSpace = subscribeSpaceSelection(abort);
    const unfollowSession = subscribeSessionGeneration(abort);
    try {
      await subscribeRosterSignals(
        () => undefined,
        connection.signal,
        (kind) => {
          if (connection.signal.aborted) return;
          opened = true;
          if (kind === "runs") void bestEffort("sync local work activity", sync.invalidate());
        },
      );
    } catch (error) {
      failure = error;
    }
    const refused = failure !== undefined && !isRetryableError(failure);
    // A space or session change aborts only this connection, so reopen without waiting.
    const waitSignal = !refused && retryDelayMs(failure, 0) > 0 ? signal : connection.signal;
    if (!waitSignal.aborted) {
      if (refused) {
        unfollowSpace();
        unfollowSession();
        signal.removeEventListener("abort", abort);
        return;
      }
      if (opened) retry = 1_000;
      await abortableDelay(
        opened ? reconnectDelayMs(failure) : retryDelayMs(failure, retry),
        waitSignal,
      );
      retry = Math.min(retry * 2, 30_000);
    }
    unfollowSpace();
    unfollowSession();
    signal.removeEventListener("abort", abort);
    if (connection.signal.aborted) {
      retry = 1_000;
      // A Space switch reopens the selected stream. Read the card again so rows
      // from the Space just left keep a follow pinned to that Space.
      if (!signal.aborted) void bestEffort("sync local work activity", sync.invalidate());
    }
  }
}

function followRows(rows: WorkActivityRow[]) {
  const wanted = new Set<string>();
  for (const row of rows) {
    const key = row.groupId ? `group:${row.groupId}` : row.botId ? `bot:${row.botId}` : "";
    if (!key || threadFollows.has(key)) {
      if (key) wanted.add(key);
      continue;
    }
    wanted.add(key);
    const follow = new AbortController();
    threadFollows.set(key, follow);
    const target = row.groupId ? { groupId: row.groupId } : { botId: row.botId! };
    void bestEffort(
      "follow work activity thread",
      followThread(target, row.spaceId, follow.signal),
    );
  }
  for (const [key, follow] of threadFollows) {
    if (wanted.has(key)) continue;
    follow.abort();
    threadFollows.delete(key);
  }
}

async function followThread(
  target: { botId: string } | { groupId: string },
  spaceId: string,
  signal: AbortSignal,
) {
  // Start from the thread's current cursor: -1 would replay the whole history.
  let cursor: number | undefined;
  let retry = 1_000;
  while (!signal.aborted) {
    let failure: unknown;
    let opened = false;
    try {
      // threads/get and threads/subscribe look the bot up in the request Space.
      const requestContext = await captureApiRequestContext(spaceId);
      if (signal.aborted) return;
      if (cursor === undefined) {
        const snapshot = await rpc("threads/get", target, { requestContext });
        if (signal.aborted) return;
        cursor = snapshot.cursor;
      }
      await subscribeThread(
        target,
        cursor,
        (event) => {
          if (signal.aborted) return;
          opened = true;
          if (typeof event.seq === "number") cursor = Math.max(cursor ?? -1, event.seq);
          // Streamed reply text is not a new step; the card reads the latest activity line.
          if (
            event.type === "thread.progress" &&
            event.payload?.streaming === true &&
            event.payload?.activity !== true
          )
            return;
          void bestEffort("sync local work activity", sync.invalidate());
        },
        signal,
        requestContext,
      );
    } catch (error) {
      failure = error;
    }
    if (signal.aborted) return;
    const refused = failure !== undefined && !isRetryableError(failure);
    if (refused) return;
    if (opened) retry = 1_000;
    await abortableDelay(opened ? reconnectDelayMs(failure) : retryDelayMs(failure, retry), signal);
    retry = Math.min(retry * 2, 30_000);
  }
}
