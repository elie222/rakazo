import { t } from "@lingui/core/macro";
import { isModelRequiredSendError } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { Alert, AppState } from "react-native";
import type { ApiRequestContext, RpcArgs } from "../../api/api";
import {
  captureApiRequestContext,
  currentApiBase,
  isServerReachable,
  passwordChangeInFlight,
  rpc,
  selectedSpaceId,
  subscribeServerReachable,
} from "../../api/api";
import {
  currentReadySessionGeneration,
  currentSessionGeneration,
  loadSessionToken,
  loadVerifiedScope,
  subscribeSessionGeneration,
} from "../../api/session";
import { errorText } from "../../api/user-error";
import { verifiedScope } from "../../api/verified-scope";
import { artifactCacheSession } from "../../artifacts/artifact-cache-session";
import { uploadLargeAttachment } from "../../artifacts/artifact-upload";
import type { SavedChatsScope } from "../../inbox/saved-chats";
import { askToAddModel } from "../../models/model-settings";
import { foregroundCalendarDeviceKey } from "../../personal-calendar/device-calendar-key";
import { hasSavedUnsentSends, outboxDisk } from "./outbox-disk";
import type { OutboxScope } from "./thread-feedback";
import {
  configureUnsentSends,
  hasUnsentSends,
  restoreUnsentSends,
  sendWaitingMessages,
  unsentSendsReadable,
} from "./thread-feedback";

let readCurrentSavedChatsScope: (() => SavedChatsScope | null) | undefined;
void bestEffort(
  "load saved chats scope",
  import("../../inbox/saved-chats").then((mod) => {
    readCurrentSavedChatsScope = mod.currentSavedChatsScope;
  }),
);

let activeScope: (OutboxScope & { generation: number; selectionId: string | null }) | null = null;
function scope() {
  return activeScope &&
    activeScope.generation === currentSessionGeneration() &&
    activeScope.apiBase === currentApiBase()
    ? activeScope
    : null;
}
function adoptScope(next: OutboxScope & { generation: number; selectionId: string | null }) {
  // The drain uses scope identity to reject stale receipts. Concurrent restores and
  // default-space lookups can resolve to the same scope while a send is pending.
  const current = scope();
  if (
    !current ||
    current.spaceId !== next.spaceId ||
    current.userId !== next.userId ||
    current.cacheSession !== next.cacheSession
  ) {
    activeScope = next;
  }
}
function prepareScopeSync(): boolean {
  const generation = currentSessionGeneration();
  const apiBase = currentApiBase();
  const spaceId = selectedSpaceId();
  const current = scope();
  if (current && (spaceId ? current.spaceId === spaceId : current.selectionId === null)) {
    restoreUnsentSends();
    return true;
  }
  const known = readCurrentSavedChatsScope?.();
  if (
    known &&
    known.apiBase === apiBase &&
    known.sessionGeneration === generation &&
    known.selectionId === spaceId
  ) {
    adoptScope({
      apiBase: known.apiBase,
      spaceId: known.spaceId,
      userId: known.userId,
      cacheSession: known.namespace,
      generation: known.sessionGeneration,
      selectionId: known.selectionId,
    });
    restoreUnsentSends();
    return true;
  }
  return false;
}
async function loadUnsentSends(): Promise<void> {
  const generation = currentSessionGeneration();
  const apiBase = currentApiBase();
  for (;;) {
    if (prepareScopeSync()) return;
    const spaceId = selectedSpaceId();
    let verified: { userId: string; spaceId: string };
    try {
      const saved = await loadVerifiedScope();
      verified =
        saved?.apiBase === apiBase && (spaceId || saved.selectionId === null)
          ? saved
          : await verifiedScope();
    } catch (error) {
      if (
        generation === currentSessionGeneration() &&
        apiBase === currentApiBase() &&
        spaceId !== selectedSpaceId()
      )
        continue;
      throw error;
    }
    const cacheSession = await artifactCacheSession(await loadSessionToken());
    if (generation !== currentSessionGeneration() || apiBase !== currentApiBase())
      throw new Error(t`Failed to send message`);
    if (spaceId !== selectedSpaceId()) continue;
    adoptScope({
      apiBase,
      spaceId: spaceId ?? verified.spaceId,
      userId: verified.userId,
      cacheSession,
      generation,
      selectionId: spaceId,
    });
    restoreUnsentSends();
    return;
  }
}

/** The latest restore attempt, never rejected: false when it could not load the queue. */
let restoreAttempt: Promise<boolean> = Promise.resolve(true);

/**
 * Waits for the latest queue restore, following any attempt that replaces it meanwhile, so a
 * not-yet-loaded queue cannot look empty. False means the queue on disk is unknown or still
 * holds unsent messages. Judged when asked, because clearing the queue makes it known again.
 */
export async function unsentSendsRestored(): Promise<boolean> {
  for (;;) {
    const attempt = restoreAttempt;
    const loaded = await attempt;
    if (attempt !== restoreAttempt) continue;
    // A restore that could not read the saved queue leaves it unknown, not empty.
    if (!unsentSendsReadable()) return false;
    if (loaded) return true;
    // A restore that failed before reading disk (for example while offline, signed out, or
    // during a space switch) hides nothing when the saved queue on disk is empty.
    return !savedQueueOnDisk();
  }
}

function savedQueueOnDisk() {
  try {
    return hasSavedUnsentSends();
  } catch {
    // An unreadable queue is unknown, not empty.
    return true;
  }
}

/**
 * Prepares the outbox synchronously when the active Space and session scope are already verified
 * in memory, avoiding Keychain reads or `rpc("me")` before painting an optimistic send.
 */
export function tryPrepareUnsentSendsSync(): boolean {
  if (!prepareScopeSync()) return false;
  restoreAttempt = Promise.resolve(true);
  return true;
}

export function prepareUnsentSends(): Promise<void> {
  if (tryPrepareUnsentSendsSync()) return Promise.resolve();
  const attempt = loadUnsentSends();
  restoreAttempt = attempt.then(
    () => true,
    () => false,
  );
  return attempt;
}
/** Pins an attempt's request to the current server and session, and to the Space it was sent in. */
async function attemptContext(spaceId: string | null): Promise<ApiRequestContext> {
  const generation = currentSessionGeneration();
  const context = await captureApiRequestContext();
  if (generation !== currentSessionGeneration()) throw new Error("Session changed");
  const headers = { ...context.headers };
  if (spaceId) headers["x-rakazo-space-id"] = spaceId;
  else delete headers["x-rakazo-space-id"];
  return { ...context, headers };
}

// Configure the wipe before bootstrap can replace credentials or the saved server.
configureUnsentSends({
  foregroundCalendarDeviceKey,
  seedImagePreview: async (target, artifactId, mimeType, source) => {
    const generation = currentSessionGeneration();
    const selectionId = selectedSpaceId();
    const { seedImageArtifactPreview } = await import("../../artifacts/artifact-open");
    await seedImageArtifactPreview(target, artifactId, mimeType, {
      ...source,
      expectedScope: source.expectedScope
        ? { ...source.expectedScope, selectionId, generation }
        : undefined,
    });
  },
  request: async (proc, body, options, spaceId) => {
    const requestContext = await attemptContext(spaceId);
    return rpc(proc, ...([body, { ...options, requestContext }] as RpcArgs<typeof proc>));
  },
  upload: (file, spaceId) => uploadLargeAttachment(file, () => attemptContext(spaceId)),
  serverReachable: isServerReachable,
  passwordChanging: passwordChangeInFlight,
  scope,
  disk: outboxDisk,
  errorText: (error) => errorText(error, t`Failed to send message`),
  notDelivered: (attempt) => {
    if (isModelRequiredSendError(attempt.error)) {
      askToAddModel();
    } else if (!attempt.imageConfirmation) {
      Alert.alert(t`Failed to send message`, attempt.error);
    }
  },
});
export function startUnsentSends(): () => void {
  let stopped = false;
  const retry = (force = false) =>
    void prepareUnsentSends()
      .then(() => {
        if (!stopped) return sendWaitingMessages(force);
      })
      .catch(() => undefined);
  retry();
  const reachable = subscribeServerReachable(() => {
    if (isServerReachable()) retry();
  });
  const appState = AppState.addEventListener("change", (state) => {
    if (state === "active") retry(true);
  });
  // Other session changes empty the queue; a password change keeps it for the new session.
  const session = subscribeSessionGeneration(() => {
    if (currentReadySessionGeneration() !== currentSessionGeneration()) return;
    if (hasUnsentSends()) retry();
    // A ready session restores again, so a failure from a signed-out launch does not linger.
    else void prepareUnsentSends().catch(() => undefined);
  });
  return () => {
    stopped = true;
    reachable();
    appState.remove();
    session();
  };
}
