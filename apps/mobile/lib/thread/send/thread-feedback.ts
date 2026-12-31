import { t } from "@lingui/core/macro";
import type { AgentSkillCatalogEntry, ReplyQuoteInput, RpcPath } from "@rakazo/contracts";
import type {
  ComposerMention,
  LiveThreadMessage,
  OutboxAttempt,
  OutboxEffect,
  OutboxEvent,
  OutboxScope,
  OutboxState,
  resolveComposerSendPlan,
  SendState,
} from "@rakazo/core";
import {
  abortableDelay,
  createOutboxState,
  errorStatus,
  isAttemptInScope,
  isImageInputConfirmation,
  isLiveMessage,
  isModelRequiredSendError,
  isOutboxClearPending,
  isOutboxDiskReadable,
  isOutboxRestored,
  isServerUnreachable,
  reduceOutbox,
  replyTextWithComments,
  retryDelayMs,
  unmatchedSends,
  waitingOutboxAttempts,
} from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { RpcOptions, rpc } from "../../api/api";
import type { AttachmentUpload } from "../../artifacts/artifact-upload";
import type { PickedAttachment } from "../../composer/pick-attachments";

export type ComposerSnapshot = {
  promptText: string;
  mentions: ComposerMention[];
  skills: AgentSkillCatalogEntry[];
  replyTargetId?: string;
  replyQuotes: ReplyQuoteInput[];
  attachmentIds: string[];
};

export function settleComposer(submitted: ComposerSnapshot, current: ComposerSnapshot) {
  return {
    clearComposer: JSON.stringify(current) === JSON.stringify(submitted),
  };
}

export type SendPayload = {
  originThreadKey: string;
  displayText: string;
  replyPreview: string | null;
  sideThreadId?: string;
  initialBotTarget?: string;
  botTarget?: string;
  groupTarget?: string;
  reroutedToGroup: boolean;
  plan: ReturnType<typeof resolveComposerSendPlan>;
  attachments: PickedAttachment[];
  replyTargetId?: string;
  helperReply?: true;
  /** Only in sends saved by an earlier release, which quoted one passage. */
  replyQuote?: string | null;
  replyQuotes?: ReplyQuoteInput[];
  /** A reply to a page's card, sent from the page: it quotes nothing. */
  fromPage?: true;
  /** The chat on screen: a bot that has since switched between shared and private chats refuses it. */
  expectedThreadId?: string;
};

export type SendAttempt = SendState & {
  payload: SendPayload;
  clientNonce: string;
  artifactIds: Map<string, string>;
  afterSeq?: number;
  /** The run the accepted send started, shown as queued until the thread reports it. */
  acceptedRun?: { runId: string; taskId: string };
  apiBase: string;
  spaceId: string | null;
  userId: string;
  cacheSession: string;
  /** The signed-in session the attempt began in; a failure after sign-out is dropped. */
  session: number;
  error?: string;
  retry?: number;
  imageConfirmation?: boolean;
  imageHandling?: "file";
};

const UPLOAD_TIMEOUT_MS = 60_000;

type SeedUploadedImagePreview = (
  target: { botId: string } | { groupId: string },
  artifactId: string,
  mimeType: string,
  source: {
    previewUri?: string;
    contentBase64?: string;
    size?: { width: number; height: number };
    expectedScope?: {
      apiBase: string;
      userId: string;
      cacheSession: string;
    };
  },
) => Promise<void>;

export async function deliverSend(
  payload: SendPayload,
  attempt: SendAttempt,
  request: typeof rpc,
  foregroundCalendarDeviceKey?: () => string | undefined,
  seedImagePreview?: SeedUploadedImagePreview,
  upload?: (file: AttachmentUpload) => Promise<{ id: string } | null>,
): Promise<number | undefined> {
  const { plan, groupTarget, botTarget, reroutedToGroup, attachments } = payload;
  const target = groupTarget
    ? { groupId: groupTarget }
    : { botId: botTarget!, expectedThreadId: payload.expectedThreadId };
  if (!plan.shouldSend) {
    if (plan.shouldRunRoutines)
      await request("threads/sendWithRoutines", {
        ...target,
        clientNonce: attempt.clientNonce,
        routineIds: plan.routineIds,
      });
    return undefined;
  }
  const artifactTarget = groupTarget ? { groupId: groupTarget } : { botId: botTarget! };
  const artifactIds: string[] = [];
  for (const [index, pending] of attachments.entries()) {
    let id = attempt.artifactIds.get(pending.id);
    if (!id) {
      const file = {
        ...target,
        name: pending.name,
        mimeType: pending.mimeType,
        contentBase64: pending.contentBase64,
        clientNonce: `${attempt.clientNonce}:${index}`,
      };
      const artifact =
        (await upload?.(file)) ??
        (await request("artifacts/create", file, { timeoutMs: UPLOAD_TIMEOUT_MS }));
      id = artifact.id;
      attempt.artifactIds.set(pending.id, id);
    }
    if (
      seedImagePreview &&
      pending.mimeType.startsWith("image/") &&
      (pending.previewUri || pending.contentBase64)
    ) {
      void bestEffort(
        "seed uploaded image preview",
        seedImagePreview(artifactTarget, id, pending.mimeType, {
          previewUri: pending.previewUri,
          contentBase64: pending.contentBase64,
          size:
            pending.width && pending.height
              ? { width: pending.width, height: pending.height }
              : undefined,
          expectedScope: {
            apiBase: attempt.apiBase,
            userId: attempt.userId,
            cacheSession: attempt.cacheSession,
          },
        }),
      );
    }
    artifactIds.push(id);
  }
  const deviceKey = groupTarget ? undefined : foregroundCalendarDeviceKey?.();
  const message = {
    ...target,
    ...(payload.sideThreadId && { sideThreadId: payload.sideThreadId }),
    clientNonce: attempt.clientNonce,
    imageHandling: attempt.imageHandling ?? "confirm",
    text: plan.trimmed || undefined,
    mentions: plan.mentionPayload.length ? plan.mentionPayload : undefined,
    artifactIds: artifactIds.length ? artifactIds : undefined,
    helperReply: reroutedToGroup ? undefined : payload.helperReply,
    replyToMessageId: reroutedToGroup ? undefined : payload.replyTargetId,
    replyQuote: reroutedToGroup ? undefined : (payload.replyQuote ?? undefined),
    replyQuotes: reroutedToGroup ? undefined : payload.replyQuotes,
    fromPage: reroutedToGroup ? undefined : payload.fromPage,
    ...(deviceKey && { nativeCalendarDeviceKey: deviceKey }),
  } as const;
  // The routines run in the same server operation as the message: both or neither.
  const sent = plan.shouldRunRoutines
    ? (await request("threads/sendWithRoutines", { ...message, routineIds: plan.routineIds })).send
    : undefined;
  // Runs already saved for this nonce return no message; the plain send saves or replays it.
  const accepted = sent ?? (await request("threads/send", message));
  if (accepted.runId && accepted.taskId)
    attempt.acceptedRun = { runId: accepted.runId, taskId: accepted.taskId };
  return accepted.seq;
}

export type { OutboxScope };
export type UnsentDisk = {
  admit(attempt: SendAttempt): boolean;
  hydrate(attempt: SendAttempt): Promise<void>;
  forget(attempt: SendAttempt): void;
  save(attempts: SendAttempt[]): void;
  load(session: number, scope: OutboxScope): SendAttempt[];
  clear(): void;
};
type Config = {
  request(
    proc: RpcPath,
    body: unknown,
    options: RpcOptions | undefined,
    spaceId: string | null,
  ): Promise<unknown>;
  /** Streams an attachment too large for `artifacts/create`; null leaves it to that call. */
  upload?(file: AttachmentUpload, spaceId: string | null): Promise<{ id: string } | null>;
  scope(): OutboxScope | null;
  foregroundCalendarDeviceKey?(): string | undefined;
  seedImagePreview?: SeedUploadedImagePreview;
  serverReachable(): boolean;
  /** True while a password change may have revoked the session before replacing it. */
  passwordChanging(): boolean;
  disk: UnsentDisk;
  errorText(error: unknown): string;
  notDelivered(attempt: SendAttempt): void;
};
let config: Config | undefined;
let coordinator: OutboxState<OutboxAttempt> = createOutboxState();
let nextAttemptId = 1;
const liveById = new Map<number, SendAttempt>();
let idByLive = new WeakMap<SendAttempt, number>();
let unsentSends: SendAttempt[] = [];
const memoryOnly = new WeakSet<SendAttempt>();
/** Memory-only sends whose files were already written; the next save lists them again. */
const writtenFiles = new WeakSet<SendAttempt>();
/** Memory-only sends that may have files no index lists: a failed admission or deletion left them. */
const unlistedFiles = new WeakSet<SendAttempt>();
/** True when the next index save lists the send: it was never memory-only, or its files are written. */
function isListed(attempt: SendAttempt) {
  return !memoryOnly.has(attempt) || writtenFiles.has(attempt);
}
let running: Promise<void> | undefined;
let activeDrainId = 0;
let rateLimitController: AbortController | undefined;

const watchers = new Set<() => void>();
const deliveredListeners = new Set<(attempt: SendAttempt) => void>();
/** Removed sends whose files wait for a saved index that no longer lists them. */
const removed = new Set<SendAttempt>();
export const OUTBOX_MAX_ENTRIES = 20;

function toCoordinatorAttempt(attempt: SendAttempt, id: number): OutboxAttempt {
  return {
    id,
    clientNonce: attempt.clientNonce,
    payload: {
      originThreadKey: attempt.payload.originThreadKey,
      expectedThreadId: attempt.payload.expectedThreadId,
      reroutedToGroup: attempt.payload.reroutedToGroup,
    },
    ...(attempt.state === "accepted"
      ? { state: "accepted" as const, acceptedSeq: attempt.acceptedSeq }
      : { state: attempt.state }),
    afterSeq: attempt.afterSeq,
    apiBase: attempt.apiBase,
    spaceId: attempt.spaceId,
    userId: attempt.userId,
    cacheSession: attempt.cacheSession,
    session: attempt.session,
    error: attempt.error,
    retry: attempt.retry,
    imageConfirmation: attempt.imageConfirmation,
  };
}

function registerLiveAttempt(attempt: SendAttempt): OutboxAttempt {
  const existing = idByLive.get(attempt);
  const id = existing ?? nextAttemptId++;
  idByLive.set(attempt, id);
  liveById.set(id, attempt);
  return toCoordinatorAttempt(attempt, id);
}

function syncLiveAttempts(state: OutboxState<OutboxAttempt>) {
  for (const entry of state.attempts) {
    const live = liveById.get(entry.id);
    if (!live) continue;
    if (entry.state === "accepted") {
      live.state = "accepted";
      live.acceptedSeq = entry.acceptedSeq;
    } else {
      live.state = entry.state;
      live.acceptedSeq = undefined;
    }
    live.afterSeq = entry.afterSeq;
    live.error = entry.error;
    live.retry = entry.retry;
    live.imageConfirmation = entry.imageConfirmation;
  }
}

function subscribe(watcher: () => void) {
  watchers.add(watcher);
  return () => {
    watchers.delete(watcher);
  };
}
function getUnsentSends() {
  return unsentSends;
}
function waiting() {
  return waitingOutboxAttempts(coordinator)
    .map((entry) => liveById.get(entry.id))
    .filter((attempt): attempt is SendAttempt => attempt !== undefined);
}
function tryDisk<T>(operation: () => T, fallback: T): T {
  try {
    return operation();
  } catch (error) {
    console.warn("Outbox storage unavailable", error);
    return fallback;
  }
}
function finishPendingClear() {
  if (isOutboxClearPending(coordinator)) {
    const cleared = tryDisk(() => {
      config!.disk.clear();
      return true;
    }, false);
    if (cleared) applyCoordinator({ type: "pending-clear-succeeded" });
  }
  return !isOutboxClearPending(coordinator);
}
/**
 * Admission clears the attachment bytes on the attempt it writes. Handing it a copy with
 * detached attachments writes the same files while the objects a running delivery captured
 * keep their bytes; nothing holds the copy once admission returns.
 */
function detachedForAdmission(attempt: SendAttempt): SendAttempt {
  return {
    ...attempt,
    payload: {
      ...attempt.payload,
      attachments: attempt.payload.attachments.map((attachment) => ({ ...attachment })),
    },
  };
}

/** Admits a detached copy; the live attachments take its file previews but keep their bytes. */
function admitCopy(attempt: SendAttempt) {
  const copy = detachedForAdmission(attempt);
  if (!config!.disk.admit(copy)) return false;
  copy.payload.attachments.forEach((admitted, index) => {
    attempt.payload.attachments[index]!.previewUri = admitted.previewUri;
  });
  return true;
}

/** Admits a memory-only send again, first deleting files no index lists if they block it. */
function admitAgain(attempt: SendAttempt, attempts: SendAttempt[]) {
  if (admitCopy(attempt)) return true;
  if (!unlistedFiles.has(attempt)) return false;
  // The folder belongs to another send with this nonce whose files are listed or written.
  const owned = [...attempts, ...unsentSends].some(
    (other) => other !== attempt && other.clientNonce === attempt.clientNonce && isListed(other),
  );
  if (owned) return false;
  config!.disk.forget(attempt);
  return admitCopy(attempt);
}

/** Saves the index, then deletes files only once it no longer lists them. */
function save(attempts: SendAttempt[]) {
  return tryDisk(() => {
    if (!finishPendingClear() || !isOutboxDiskReadable(coordinator)) return false;
    // A write error left these in memory only. Ones whose files were written join this index
    // directly; the others admit again on a detached copy, and a successful admission is
    // recorded at once, so a later save lists it rather than re-admitting over its own
    // files. What still cannot reach disk waits for a later save without blocking the others.
    for (const attempt of attempts) {
      if (isListed(attempt)) continue;
      const admitted = tryDisk(() => admitAgain(attempt, attempts), undefined);
      if (admitted) {
        writtenFiles.add(attempt);
        unlistedFiles.delete(attempt);
      } else if (admitted === undefined) unlistedFiles.add(attempt);
    }
    const listed = attempts.filter(isListed);
    config!.disk.save(listed);
    // Only now does the index on disk list them; until it does, memory stays their only copy.
    // A running delivery keeps the bytes it captured until it finishes; the rest read from disk.
    for (const attempt of listed) {
      if (!memoryOnly.has(attempt)) continue;
      memoryOnly.delete(attempt);
      writtenFiles.delete(attempt);
      removed.delete(attempt);
      if (attempt.state !== "pending")
        for (const attachment of attempt.payload.attachments) attachment.contentBase64 = "";
    }
    for (const attempt of removed) {
      removed.delete(attempt);
      if (listed.some((a) => a.clientNonce === attempt.clientNonce)) continue;
      config!.disk.forget(attempt);
      // Sent again, it keeps its bytes in memory until a new admission and index save succeed.
      writtenFiles.delete(attempt);
      unlistedFiles.add(attempt);
    }
    return true;
  }, false);
}
function notifyWatchers() {
  unsentSends = coordinator.attempts
    .map((entry) => liveById.get(entry.id))
    .filter((attempt): attempt is SendAttempt => attempt !== undefined);
  for (const watcher of watchers) watcher();
}
function inScope(attempt: SendAttempt) {
  return isAttemptInScope(attempt, config?.scope(), coordinator.session);
}

function scheduleRateLimit(delayMs: number) {
  rateLimitController?.abort();
  const controller = new AbortController();
  rateLimitController = controller;
  void bestEffort(
    "resume rate-limited outbox",
    abortableDelay(delayMs, controller.signal).then(() => {
      if (rateLimitController !== controller) return;
      rateLimitController = undefined;
      const effects = applyCoordinator({ type: "rate-limit-elapsed" });
      const start = effects.find((effect) => effect.type === "start-drain");
      if (start) return runDrain(start.force);
    }),
  );
}

function applyCoordinator(event: OutboxEvent<OutboxAttempt>): OutboxEffect[] {
  const { state, effects } = reduceOutbox(coordinator, event);
  coordinator = state;
  syncLiveAttempts(coordinator);
  for (const effect of effects) {
    switch (effect.type) {
      case "abort-rate-limit":
        rateLimitController?.abort();
        rateLimitController = undefined;
        break;
      case "schedule-rate-limit":
        scheduleRateLimit(effect.delayMs);
        break;
      case "delivered": {
        const live = liveById.get(effect.attemptId);
        if (!live) break;
        if (effect.seq !== undefined) {
          live.state = "accepted";
          live.acceptedSeq = effect.seq;
        }
        for (const listener of deliveredListeners) listener(live);
        break;
      }
      case "forget": {
        const live = liveById.get(effect.attemptId);
        if (live) {
          removed.add(live);
          liveById.delete(effect.attemptId);
        }
        break;
      }
      case "persist":
        if (isOutboxRestored(coordinator) && config) save(waiting());
        break;
      case "notify":
        notifyWatchers();
        break;
      case "not-delivered": {
        const live = liveById.get(effect.attemptId);
        if (live) config?.notDelivered(live);
        break;
      }
      case "start-drain":
      case "continue-drain":
      case "stop-drain-pass":
      case "deliver":
        break;
    }
  }
  return effects;
}

export function configureUnsentSends(next: Config) {
  config = next;
}
export function restoreUnsentSends() {
  const scope = config?.scope();
  if (isOutboxRestored(coordinator) || !scope || !config) return;
  // Restore before the first write; repeated preparation cannot duplicate nonces.
  // Leave unread messages intact until a later launch can restore them.
  const loaded = tryDisk(() => config!.disk.load(coordinator.session, scope), undefined);
  if (loaded === undefined) {
    applyCoordinator({ type: "restore-failed" });
    return;
  }
  const entries = loaded.map((attempt) => registerLiveAttempt(attempt));
  applyCoordinator({ type: "restore-succeeded", loaded: entries });
}
export function clearUnsentSends() {
  activeDrainId += 1;
  running = undefined;
  removed.clear();
  liveById.clear();
  idByLive = new WeakMap();
  const diskCleared = tryDisk(() => {
    config?.disk.clear();
    return true;
  }, false);
  applyCoordinator({ type: "clear", diskCleared });
}
/** Messages still waiting to be delivered; an accepted one only waits for its echo. */
export function hasUnsentSends() {
  return waitingOutboxAttempts(coordinator).length > 0;
}
export function isMemoryOnlySend(attempt: SendAttempt) {
  return memoryOnly.has(attempt);
}
/** False after a restore could not read the saved queue: an empty list then proves nothing. */
export function unsentSendsReadable() {
  return isOutboxDiskReadable(coordinator);
}
// Alias kept for existing sign-out callers.
export const clearFailedSends = clearUnsentSends;
export function confirmEchoes(threadKey: string, seqs: Iterable<number>) {
  applyCoordinator({ type: "confirm-echoes", threadKey, seqs });
}
export function subscribeDelivered(listener: (attempt: SendAttempt) => void) {
  deliveredListeners.add(listener);
  return () => {
    deliveredListeners.delete(listener);
  };
}

function runDrain(initialForce: boolean): Promise<void> {
  const drainId = ++activeDrainId;
  const task = (async () => {
    let nextForce = initialForce;
    for (;;) {
      let allowUnreachable = nextForce;
      while (config && activeDrainId === drainId) {
        const effects = applyCoordinator({
          type: "dispatch-next",
          scope: config.scope(),
          serverReachable: config.serverReachable(),
          allowUnreachable,
          hasMemoryOnly: unsentSends.some(isMemoryOnlySend),
        });
        allowUnreachable = false;
        const deliverEffect = effects.find((effect) => effect.type === "deliver");
        if (!deliverEffect) break;
        const attempt = liveById.get(deliverEffect.attemptId);
        if (!attempt) break;
        const { dispatchedScope } = deliverEffect;
        try {
          const assertInScope = () => {
            if (!inScope(attempt)) throw new Error("Session changed");
          };
          const request = ((proc: RpcPath, body?: unknown, options?: RpcOptions) => {
            assertInScope();
            return config!.request(proc, body, options, attempt.spaceId);
          }) as typeof rpc;
          const upload = async (file: AttachmentUpload) => {
            assertInScope();
            return (await config!.upload?.(file, attempt.spaceId)) ?? null;
          };
          if (!memoryOnly.has(attempt)) await config.disk.hydrate(attempt);
          const seq = await deliverSend(
            attempt.payload,
            attempt,
            request,
            config.foregroundCalendarDeviceKey,
            config.seedImagePreview,
            upload,
          );
          applyCoordinator({
            type: "dispatch-accepted",
            attemptId: deliverEffect.attemptId,
            seq,
            currentScope: config.scope(),
            dispatchedScope,
          });
        } catch (error) {
          const status = errorStatus(error);
          const responseError =
            status === undefined && error && typeof error === "object" && "cause" in error
              ? error.cause
              : error;
          const sendStatus = errorStatus(responseError);
          const unreachable = isServerUnreachable(error);
          // A password change revokes the token before its replacement arrives; the send waits
          // for the new session. Any other 401 is refused as usual.
          const waitingForRetry =
            sendStatus === 429 || (sendStatus === 401 && config.passwordChanging());
          const refused =
            !isModelRequiredSendError(error) &&
            status &&
            status >= 400 &&
            status < 500 &&
            // A 409 or 426 clears once teaching stops or the app updates.
            ![408, 409, 425, 426, 429].includes(status);
          const failedEffects = applyCoordinator({
            type: "dispatch-failed",
            attemptId: deliverEffect.attemptId,
            currentScope: config.scope(),
            dispatchedScope,
            outcome: waitingForRetry || unreachable ? "queue" : refused ? "refuse" : "fail",
            rateLimitDelayMs: sendStatus === 429 ? retryDelayMs(responseError, 1_000) : undefined,
            errorText: config.errorText(error),
            imageConfirmation: isImageInputConfirmation(error),
          });
          if (failedEffects.some((effect) => effect.type === "stop-drain-pass")) break;
        } finally {
          if (!memoryOnly.has(attempt))
            for (const attachment of attempt.payload.attachments) attachment.contentBase64 = "";
        }
      }
      if (activeDrainId !== drainId) return;
      const finishedEffects = applyCoordinator({ type: "drain-pass-finished" });
      const cont = finishedEffects.find((effect) => effect.type === "continue-drain");
      if (!cont) return;
      nextForce = cont.force;
    }
  })().finally(() => {
    if (activeDrainId !== drainId) return;
    running = undefined;
  });
  running = task;
  return task;
}

export function sendWaitingMessages(force = false): Promise<void> {
  const effects = applyCoordinator({ type: "request-drain", force });
  const start = effects.find((effect) => effect.type === "start-drain");
  if (start) return runDrain(start.force);
  return running ?? Promise.resolve();
}
export function useThreadFeedback(
  threadKey: string | undefined,
  newNonce: () => string,
  messages?: readonly LiveThreadMessage[],
) {
  const [errorState, setErrorState] = useState<{ text: string; fetch: boolean } | null>(null);
  const allSends = useSyncExternalStore(subscribe, getUnsentSends, getUnsentSends);
  const activeThread = useRef(threadKey);
  activeThread.current = threadKey;
  useEffect(() => setErrorState(null), [threadKey]);
  useEffect(() => {
    if (!threadKey) return;
    applyCoordinator({ type: "screen-mounted", threadKey });
    return () => {
      applyCoordinator({ type: "screen-unmounted", threadKey });
    };
  }, [threadKey]);
  useEffect(() => {
    if (threadKey && messages)
      confirmEchoes(
        threadKey,
        messages.flatMap((message) =>
          message.role === "user" && message.seq !== undefined && !isLiveMessage(message)
            ? [message.seq]
            : [],
        ),
      );
  }, [threadKey, messages]);
  const inChat = allSends.filter((a) => a.payload.originThreadKey === threadKey && inScope(a));
  return {
    error: errorState?.text ?? null,
    errorFromFetch: errorState?.fetch ?? false,
    setError(value: string | null, options?: { fetch?: boolean }) {
      if (threadKey === activeThread.current) {
        setErrorState(value ? { text: value, fetch: Boolean(options?.fetch) } : null);
      }
    },
    refreshed(key = threadKey) {
      if (key === activeThread.current) setErrorState(null);
    },
    unsentSends:
      messages && inChat.length
        ? unmatchedSends(messages, inChat, config?.scope()?.userId, ({ payload }) =>
            payload.attachments.length || payload.reroutedToGroup
              ? undefined
              : replyTextWithComments(
                  payload.replyQuotes?.map((quote) => quote.comment) ?? [],
                  payload.plan.trimmed,
                ),
          )
        : inChat,
    sendAttempt(payload: SendPayload): SendAttempt {
      const scope = config?.scope();
      // Saving before the restore would replace the queue still on disk.
      if (!scope || !isOutboxRestored(coordinator)) throw new Error("SESSION_CHANGED");
      if (waiting().length >= OUTBOX_MAX_ENTRIES) throw new Error(t`Too many unsent messages`);
      // Files left by a removal whose save failed still count against the disk budget.
      if (removed.size) save(waiting());
      const attempt: SendAttempt = {
        payload: { ...payload, attachments: payload.attachments.map((a) => ({ ...a })) },
        clientNonce: newNonce(),
        artifactIds: new Map(),
        state: "queued",
        session: coordinator.session,
        ...scope,
      };
      const canPersist = finishPendingClear() && isOutboxDiskReadable(coordinator);
      const admitted = canPersist
        ? tryDisk(() => config!.disk.admit(attempt), undefined)
        : undefined;
      if (admitted === false) throw new Error(t`Too many unsent messages`);
      // Save before the caller clears the composer whenever storage is available.
      if (admitted === undefined || !save([...waiting(), attempt])) {
        // A failed move may have committed; forget files only after a later index omits them.
        removed.add(attempt);
        memoryOnly.add(attempt);
        if (admitted === true) writtenFiles.add(attempt);
        else unlistedFiles.add(attempt);
        // Bytes come back from the composer; written files keep their previews.
        attempt.payload.attachments = payload.attachments.map((a, index) =>
          admitted
            ? { ...a, previewUri: attempt.payload.attachments[index]!.previewUri }
            : { ...a },
        );
      }
      return attempt;
    },
    async send(attempt: SendAttempt, force = false) {
      if (!inScope(attempt) || (attempt.state !== "queued" && attempt.state !== "failed"))
        return false;
      const entry = registerLiveAttempt(attempt);
      applyCoordinator({
        type: "enqueue",
        attempt: entry,
        scope: config?.scope() ?? null,
        force,
      });
      await sendWaitingMessages(force);
      return inScope(attempt) && attempt.acceptedSeq !== undefined;
    },
    discard(attempt: SendAttempt) {
      const id = idByLive.get(attempt);
      if (id !== undefined) {
        applyCoordinator({ type: "discard", attemptId: id });
        return;
      }
      if (attempt.state === "queued" || attempt.state === "failed" || attempt.state === "refused") {
        removed.add(attempt);
        if (isOutboxRestored(coordinator) && config) save(waiting());
        notifyWatchers();
      }
    },
  };
}
