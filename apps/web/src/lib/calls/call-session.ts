import { t } from "@lingui/core/macro";
import type { CardAnswer, ProductEvent, ThreadMessage, ThreadSnapshot } from "@rakazo/contracts";
import {
  CALL_ECHO_GUARD_MS,
  CALL_ENDED_HOLD_MS,
  callClientNonce,
  callTurn,
  createCallEnding,
  createCallReplySpeech,
  createCallSendTracker,
  createCallThreadGuard,
  createInterimBargeIn,
  errorStatus,
  failedCallTurn,
  isApprovalAskBlock,
  isCallBargeIn,
  isChatMovedError,
  isFarewell,
  isRunTerminalEvent,
  isRunWorking,
  isSecretAskBlock,
  isThreadSnapshotEvent,
  newClientId,
  pendingCallSecretAsk,
  progressMessageId,
  reduceThreadSnapshot,
  runThreadSubscription,
  speechFromBlocks,
  spokenMemory,
  withBotSpeech,
} from "@rakazo/core";
import { callFailureSpeech } from "@rakazo/i18n/voice";
import { toast } from "@rakazo/ui-web";
import { useSyncExternalStore } from "react";
import {
  newLogoAvatarActivitySource,
  openLogoAvatarActivityFeed,
  webLogoAvatarActivity,
} from "../bots/logo-avatar-activity.js";
import { reportClientError } from "../platform/monitoring";
import type { RpcClient } from "../query/rpc.js";
import { createSpaceRpc, recheckSessionOnUnauthorized, selectedSpaceId } from "../query/rpc.js";
import { errorText } from "../query/user-error";
import { callAutoLanguage } from "./call-language-preference.js";
import { pickUp } from "./call-pickup.js";
import { playCallEndSound } from "./call-sounds.js";
import type { CallApproval, CallState, StartCallOptions } from "./call-state.js";
import {
  latestCallReply,
  pendingApproval,
  recordFinishedRuns,
  replyFinished,
  runStillWorking,
  sameCallApproval,
  thenSay,
} from "./call-thread.js";
import {
  dictation as composerDictation,
  callDictation as dictation,
  recognitionLanguage,
  usesServerDictation,
} from "./dictation.js";
import type { LiveVoiceClient } from "./live-voice-client.js";
import { claimVoiceMicrophone } from "./meeting-microphone.js";
import { publishSignedInUser, watchOtherTabs } from "./signed-in-user.js";
import { speaker } from "./tts.js";
import { ensureVoiceConsent } from "./voice-consent";

let state: CallState | null = null;
/** The panel that stays up for a moment after the live call is gone. */
export type CallEndedNotice = Pick<
  CallState,
  "botId" | "botName" | "botColor" | "botAvatarSet" | "minimized"
>;
let endedNotice: CallEndedNotice | null = null;
let endedTimer: ReturnType<typeof setTimeout> | null = null;
let endedGeneration = 0;
/** The signed-in user this page belongs to; undefined until the session first resolves. */
let identity: string | null | undefined;
/** The page is being left for a new session: an answer arriving before it unloads starts nothing. */
let leaving = false;
/** Shared by every message this call sends, so the thread can group one call's exchange. */
let callId = "";
/** The Space the call's chat is in and its pinned RPC client, set by `startCall`. */
let callSpaceId: string | null = null;
let callRpc: RpcClient;
/** Cancels the ringing of a call that is hung up before it picks up. */
let microphone: AbortController | undefined;
let pickup: AbortController | null = null;
/** The bot's opening is playing: nothing else is spoken and the mic waits for it. */
let openingPending = false;
/** Requests for this call that must persist before its server-side hang-up, and the hang-ups. */
const callSends = createCallSendTracker();
/** Bumped when the session ends: a hang-up still queued then would run signed out or as someone else. */
let sessionEpoch = 0;
let transcribe: boolean | undefined;
let deviceVoice: SpeechSynthesisVoice | undefined;
let deviceLanguage: string | undefined;
/** How the microphone that is open, or last was, transcribes. */
let autoLanguage = false;
/** The caller's latest choice, taken up the next time the microphone opens. */
let chosenAutoLanguage = false;
let thread: ThreadSnapshot | null = null;
type CallTurnReceipt =
  | Awaited<ReturnType<RpcClient["threads"]["answer"]>>
  | Awaited<ReturnType<RpcClient["threads"]["send"]>>;
/** The chat the call began in; a turn is refused once the bot moves this person to another. */
let callThread = createCallThreadGuard({ onFeedLost: () => undefined });
let feed: {
  controller: AbortController;
  load: () => Promise<ThreadSnapshot | null>;
} | null = null;
/** Every bot message already spoken this call: a streaming message updates many times. */
const spokenMessageIds = new Set<string>();
/** The reply's sentences already said while its run was still writing it. */
const replySpeech = createCallReplySpeech();
/** The run whose reply is being said as it is written; null once that reply is whole. */
let streamRunId: string | null = null;
let unsubSpeech: (() => void) | null = null;
let unsubDictation: (() => void) | null = null;
let liveClient: LiveVoiceClient | null = null;
let liveMode = false;
/** This live call must not speak or listen at the expense of the voice provider's key. */
let liveOnly = false;
/** Reports what became of a call the bot placed and the user took; null once it has. */
let settleAnswer: ((started: boolean) => void) | null = null;
function settleAnswered(started: boolean): void {
  const settle = settleAnswer;
  settleAnswer = null;
  settle?.(started);
}
const ending = createCallEnding(() => endCall());
/** Pending echo guard: the microphone stays shut until it fires. */
let guardTimer: ReturnType<typeof setTimeout> | null = null;
/** A finished recording waiting for playback and its echo guard to end. */
let pendingTranscript: string | undefined;
/** Whether dictation is running, so playback can leave it open instead of restarting it. */
let micOpen = false;
/** The caller cut the reply off: there is no tail left to wait out before listening. */
let bargedIn = false;
/** A turn is in flight: its reply must be spoken even if the mic reopened meanwhile. */
let awaitingReply = false;
/** The run whose approval card the caller was sent to answer on screen. */
let approvalRunId: string | null = null;
let awaitedRunId: string | null = null;
let followUpRunId: string | undefined;
const finishedRunIds = new Set<string>();
/** Counting down an interim phrase heard over the reply, before it counts as cutting in. */
const interim = createInterimBargeIn(() => {
  if (state?.phase !== "speaking") return;
  // Never resume the cut-off message, and keep the idle it emits from reopening the mic.
  bargedIn = true;
  speaker.stop();
  sealStream();
  set({ phase: "listening", caption: "" });
});
const watchers = new Set<() => void>();

callAutoLanguage.subscribe(() => {
  if (transcribe === false || liveMode) return;
  chosenAutoLanguage = callAutoLanguage.get();
  // A turn the old choice could not open (no transcription for it) opens with the new one.
  if (state?.phase === "listening" && !micOpen && chosenAutoLanguage !== autoLanguage) {
    void openMic();
    if (micOpen) set({ caption: "" });
  }
});

export function subscribe(watcher: () => void): () => void {
  watchers.add(watcher);
  return () => watchers.delete(watcher);
}

export function getSnapshot(): CallState | null {
  return state;
}

export const callClock = {
  subscribe,
  startedAt: (id: string) => (id === callId ? (state?.connectedAt ?? null) : null),
};

export function useCallSession(): CallState | null {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function getEndedNotice(): CallEndedNotice | null {
  return endedNotice;
}

export function useCallEndedNotice(): CallEndedNotice | null {
  return useSyncExternalStore(subscribe, getEndedNotice, getEndedNotice);
}

function clearEndedNotice(): void {
  endedGeneration += 1;
  if (endedTimer) clearTimeout(endedTimer);
  endedTimer = null;
  endedNotice = null;
}

function announceCallEnded(call: CallState): void {
  clearEndedNotice();
  endedNotice = {
    botId: call.botId,
    botName: call.botName,
    botColor: call.botColor,
    botAvatarSet: call.botAvatarSet,
    minimized: call.minimized,
  };
  const generation = endedGeneration;
  endedTimer = setTimeout(() => {
    if (generation !== endedGeneration) return;
    endedTimer = null;
    endedNotice = null;
    emit();
  }, CALL_ENDED_HOLD_MS);
  playCallEndSound();
}

function emit() {
  for (const watcher of [...watchers]) watcher();
}

function set(patch: Partial<CallState>) {
  if (!state) return;
  state = { ...state, ...patch };
  emit();
}

export function startCall(call: StartCallOptions): void {
  if (leaving) return;
  finishCall(false);
  clearEndedNotice();
  if (composerDictation.state.status === "listening") composerDictation.stop("cancel");
  prepareCallAudio();
  callSpaceId = call.spaceId === undefined ? selectedSpaceId() : call.spaceId;
  callRpc = createSpaceRpc(callSpaceId);
  callId = call.answered?.callId ?? newClientId();
  const startedCallId = callId;
  settleAnswer = call.answered?.settle ?? null;
  // The bot switched between shared and private chats: this call's chat is no longer the
  // person's, so nothing more is said into it.
  callThread = createCallThreadGuard({
    threadId: call.threadId,
    onFeedLost: () => {
      if (callId === startedCallId) endCall();
    },
  });
  transcribe = call.transcribe;
  deviceVoice = call.deviceVoice;
  // A fallback playback voice can have a different region or script from the caller.
  deviceLanguage = deviceVoice ? recognitionLanguage() : undefined;
  autoLanguage = transcribe !== false && (call.autoLanguage ?? callAutoLanguage.get());
  chosenAutoLanguage = autoLanguage;
  spokenMemory.clear();
  replySpeech.clear();
  streamRunId = null;
  interim.clear();
  micOpen = false;
  bargedIn = false;
  awaitingReply = false;
  approvalRunId = null;
  awaitedRunId = null;
  finishedRunIds.clear();
  state = {
    botId: call.botId,
    botName: call.botName,
    botColor: call.botColor ?? "",
    botAvatarSet: call.botAvatarSet,
    connectedAt: null,
    phase: "ringing",
    muted: false,
    minimized: false,
    transcriptOpen: false,
    caption: "",
    heard: "",
    exchanges: [],
  };
  const subscribeLegacyAudio = () => {
    unsubSpeech = speaker.subscribe((speech) => {
      if (!state || state.phase === "ringing" || liveMode) return;
      if (openingPending && speech.status === "idle") openingPending = false;
      if (speech.status === "speaking" || (autoLanguage && speech.status === "preparing")) {
        bargedIn = false;
        set({ phase: "speaking", caption: speech.caption ?? "" });
        if (micOpen && (autoLanguage ? dictation.recordingOrStarting : dictation.recording)) {
          dictation.stop("cancel");
          micOpen = false;
        }
        // Only device recognition may listen while a reply is playing.
        void openMic();
      } else if (speech.status === "idle" && state.phase !== "listening" && !bargedIn) {
        set({ caption: "" });
        // Everything written so far was said, but the run is still writing: wait for the rest
        // with the microphone as it was while speaking.
        if (replyStillWritten()) set({ phase: "thinking" });
        else guardThenListen();
      }
      if (speech.error) set({ caption: speech.error });
    });
    unsubDictation = dictation.subscribe((heard) => {
      if (!state || liveMode) return;
      if (state.phase === "speaking" && dictation.recording) {
        dictation.stop("cancel");
        micOpen = false;
        return;
      }
      if (heard.status === "listening") {
        set({ heard: pendingCallSecretAsk(thread) ? "" : heard.transcript });
        if (state.phase === "speaking") interim.hear(heard.transcript);
      } else interim.clear();
      if (heard.error) {
        if (heard.status === "idle") micOpen = false;
        if (heard.permissionDenied) set({ microphoneError: heard.error, muted: true });
        else set({ caption: heard.error });
      }
    });
  };
  /** The first turn once the call can talk: the bot's opening when it placed the call. */
  const openTurns = (connectedAt = Date.now(), caption = "") => {
    settleAnswered(true);
    const opening = call.answered?.opening.trim();
    if (!opening) {
      set({ phase: "listening", connectedAt, caption });
      void listen();
      return;
    }
    // The bot opens the call; its speech ending hands the turn to the user.
    set({
      phase: "thinking",
      connectedAt,
      caption,
      exchanges: [{ role: "bot", text: opening }],
    });
    spokenMemory.remember(opening);
    openingPending = true;
    void speaker
      .speak(opening, { botId: call.botId, callId, spaceId: callSpaceId, deviceVoice })
      .catch(() => {
        if (callId !== startedCallId) return;
        openingPending = false;
        void listen();
      });
  };
  watchThread(call.botId);
  emit();

  if (!state || callId !== startedCallId) return;
  microphone = new AbortController();
  const { signal } = microphone;
  const neverStarted = () => {
    if (signal.aborted) return;
    settleAnswered(false);
    endCall();
  };
  const ready = claimVoiceMicrophone(signal);
  if (ready)
    void ready.then(() => {
      if (!signal.aborted) startAudio();
    }, neverStarted);
  else startAudio();
  function startAudio() {
    const hasSocket = typeof WebSocket !== "undefined";
    if (call.realtime && (hasSocket || call.realtimeOnly)) {
      liveMode = true;
      liveOnly = call.realtimeOnly === true;
      // Already picked up, so it connects rather than rings.
      if (call.answered) set({ phase: "thinking" });
      const active = () => Boolean(state && callId === startedCallId);
      const end = (error?: string) => {
        if (!active()) return;
        liveMode = false;
        liveClient = null;
        if (error) settleAnswered(false);
        endCall();
        if (error) toast.error(error);
      };
      const fallback = (reason = "") => {
        if (!active() || !state) return;
        if (liveOnly) {
          end(reason || t`Could not start the call`);
          return;
        }
        liveMode = false;
        liveClient = null;
        subscribeLegacyAudio();
        openTurns(state.connectedAt ?? undefined, reason);
      };
      if (!hasSocket) return fallback();
      const spaceId = callSpaceId;
      const connect = () =>
        import("./live-voice-client.js")
          .then(({ startLiveVoiceSession }) => {
            if (!active()) return;
            liveClient = startLiveVoiceSession({
              botId: call.botId,
              callId: startedCallId,
              spaceId,
              language: autoLanguage ? undefined : recognitionLanguage(),
              isActive: active,
              isMuted: () => Boolean(state?.muted || pendingCallSecretAsk(thread)),
              onUpdate: ({ exchange, ...patch }) => {
                if (!state) return;
                if (patch.connectedAt) settleAnswered(true);
                set({
                  ...patch,
                  ...(exchange ? { exchanges: [...state.exchanges, exchange] } : {}),
                });
                // The bot hung up while the live voice was still talking.
                if (patch.phase === "listening" && ending.current.kind === "bot_ended") endCall();
              },
              onFallback: fallback,
              onEnd: end,
            });
          })
          .catch(() => fallback());
      if (call.liveFallbacks) {
        void ensureVoiceConsent(spaceId, undefined, signal, identity ?? undefined, true).then(
          connect,
          neverStarted,
        );
      } else void connect();
      return;
    }

    subscribeLegacyAudio();

    const ringing = new AbortController();
    pickup = ringing;
    void pickUp(ringing.signal, { ring: !call.answered }).then(() => {
      if (ringing.signal.aborted || !state || callId !== startedCallId) return;
      pickup = null;
      openTurns();
    });
  }
}

export function prepareCallAudio(): void {
  speaker.unlock();
}

export function endCall(): void {
  finishCall(true);
}

/** Ends the live call. `announceEnd` keeps the panel up with "Call ended" and plays the cue. */
function finishCall(announceEnd: boolean): void {
  // Hanging up while the call still connects is the user's own end to it.
  settleAnswered(true);
  // A caller hang-up closes the call server-side, which files the marker.
  // The bot's own end_call already did that, so only tell the server when it did not.
  if (state && ending.current.kind !== "bot_ended") {
    const { botId, connectedAt } = state;
    const closingCallId = callId;
    const client = callRpc;
    const epoch = sessionEpoch;
    const durationSeconds =
      connectedAt === null ? undefined : Math.max(0, Math.round((Date.now() - connectedAt) / 1000));
    const closeServerCall = async () => {
      if (epoch !== sessionEpoch) return;
      await client.threads.endCall({
        botId,
        callId: closingCallId,
        ...(durationSeconds === undefined ? {} : { durationSeconds }),
      });
    };
    void callSends.closeAfterSends(closingCallId, closeServerCall);
  }
  dropCall(announceEnd);
}

/** Stops the call on this device only. */
function dropCall(announceEnd = false): void {
  const ended = state;
  settleAnswer = null;
  microphone?.abort();
  microphone = undefined;
  deviceVoice = undefined;
  deviceLanguage = undefined;
  pickup?.abort();
  pickup = null;
  openingPending = false;
  feed?.controller.abort();
  feed = null;
  ending.reset();
  if (guardTimer) clearTimeout(guardTimer);
  guardTimer = null;
  pendingTranscript = undefined;
  interim.clear();
  micOpen = false;
  bargedIn = false;
  awaitingReply = false;
  approvalRunId = null;
  awaitedRunId = null;
  finishedRunIds.clear();
  unsubSpeech?.();
  unsubDictation?.();
  unsubSpeech = null;
  unsubDictation = null;
  liveMode = false;
  liveClient?.close();
  liveClient = null;
  dictation.stop("cancel");
  speaker.stop();
  thread = null;
  spokenMessageIds.clear();
  spokenMemory.clear();
  replySpeech.clear();
  streamRunId = null;
  if (!ended) return;
  state = null;
  if (announceEnd) announceCallEnded(ended);
  emit();
}

/** Set once the session changed under this page; a pending sign-out then reloads instead. */
let sessionChangedHere = false;
export function sessionChangedUnderPage(): boolean {
  return sessionChangedHere;
}

/** The session is already gone: end the call without a hang-up the old user can no longer send. */
function endCallSignedOut(): void {
  sessionEpoch += 1;
  composerDictation.stop("cancel");
  dropCall();
}

/**
 * The session changed under this page: end the call here, then load a fresh page so nothing
 * from the old session, such as a pending call start or a queued request, survives.
 */
function reloadForNewSession(): void {
  endCallSignedOut();
  // A sign-out still waiting to send must not send it with the new session's cookie.
  sessionChangedHere = true;
  // Already leaving, for example signing out: that page load is fresh too.
  if (leaving) return;
  leaving = true;
  window.location.reload();
}

/**
 * Hangs up while the session still exists, waiting at most `CALL_HANG_UP_WAIT_MS` for pending
 * sends and hang-ups. Hang-ups still queued after that are dropped: by the time they run, the
 * cookie they send may belong to no one or to another user. The page is left right after.
 */
export async function endCallBeforeSignOut(): Promise<void> {
  leaving = true;
  composerDictation.stop("cancel");
  endCall();
  await callSends.closesSettled();
  sessionEpoch += 1;
}

/** The page is being left for a new session: nothing more may be sent for the old one. */
export function isLeavingSession(): boolean {
  return leaving;
}

/** A call belongs to the signed-in user: when that user changes or signs out, the page reloads. */
export function syncCallIdentity(userId: string | null): void {
  const previous = identity;
  if (previous === userId) return;
  identity = userId;
  publishSignedInUser(userId);
  if (typeof previous === "string") reloadForNewSession();
  else if (userId !== null) watchOtherTabs(() => identity, reloadForNewSession);
}

/** This page signed out and leaves on its own: other tabs reload, this one does not. */
export function forgetSignedInUser(): void {
  identity = null;
  publishSignedInUser(null);
}

export function toggleMute(): void {
  if (!state) return;
  const muted = !state.muted;
  set({ muted, microphoneError: undefined });
  if (liveMode) {
    liveClient?.setMuted(muted);
    return;
  }
  if (muted) {
    pendingTranscript = undefined;
    dictation.stop("cancel");
    micOpen = false;
    set({ heard: "" });
    return;
  }
  if (state.phase === "listening") {
    set({ caption: "" });
    void listen();
  } else if (state.phase === "speaking") void openMic();
}

export function toggleTranscript(): void {
  if (!state) return;
  set({ transcriptOpen: !state.transcriptOpen });
}

export function setCallMinimized(minimized: boolean): void {
  if (!state) return;
  set({ minimized });
}

/** Live feed for the bot on the call, independent of whichever thread is on screen. */
function watchThread(botId: string) {
  const controller = new AbortController();
  const avatarSource = newLogoAvatarActivitySource();
  const feedCallId = callId;
  const client = callRpc;
  let requestEpoch = 0;
  let acceptedEpoch = 0;
  const isCurrent = () =>
    feed?.controller === controller &&
    !controller.signal.aborted &&
    callId === feedCallId &&
    state?.botId === botId;
  const load = async () => {
    if (!isCurrent()) return null;
    const request = ++requestEpoch;
    const next = await client.threads.get({ botId }, { signal: controller.signal });
    if (!isCurrent()) return null;
    if (request < acceptedEpoch) return thread;
    if (thread?.threadId === next.threadId && thread.cursor > next.cursor) return thread;
    acceptedEpoch = request;
    webLogoAvatarActivity.reconcile(next);
    return commit(next);
  };
  // The subscription stops retrying on a 401 and a stalled session lookup may never route to
  // sign-in, so the call ends on any refused request. A session that expires mid-stream arrives
  // as an error inside an HTTP 200, which the response hook never sees: recheck it here too.
  const endOnUnauthorized = (error: unknown): never => {
    if (errorStatus(error) === 401 && isCurrent()) {
      recheckSessionOnUnauthorized(401);
      endCallSignedOut();
    }
    throw error;
  };
  const loadOrEnd = () => load().catch(endOnUnauthorized);
  feed = { controller, load: loadOrEnd };
  async function* endOnUnauthorizedEvents(events: AsyncIterable<ProductEvent>) {
    try {
      yield* events;
    } catch (error) {
      endOnUnauthorized(error);
    }
  }
  void runThreadSubscription({
    signal: controller.signal,
    loadInitial: loadOrEnd,
    loadHead: () =>
      client.threads.head({ botId }, { signal: controller.signal }).catch(endOnUnauthorized),
    refresh: loadOrEnd,
    currentSnapshot: () => thread,
    subscribe: async (cursor, signal) =>
      endOnUnauthorizedEvents(
        await openLogoAvatarActivityFeed(avatarSource, thread, cursor, signal, () =>
          client.threads.subscribe({ botId, cursor }, { signal }),
        ).catch(endOnUnauthorized),
      ),
    beforeEvent: (event) => webLogoAvatarActivity.apply(avatarSource, event),
    applyEvent: (event) => {
      if (event.runId && isRunTerminalEvent(event)) finishedRunIds.add(event.runId);
      if (isThreadSnapshotEvent(event)) commit(reduceThreadSnapshot(thread, event));
    },
    onEvent: (event) => {
      // The bot hung up: speak the farewell it wrote and stop there — the rest of its
      // work lands in the thread as chat, which the caller is no longer listening to.
      if (event.type !== "thread.call.ended" || event.payload.callId !== callId) return;
      if (ending.current.kind === "bot_ended") return;
      ending.botEnded();
      if (liveMode && liveOnly) {
        // The live voice has said its goodbye, or is saying it: nothing else may speak here.
        if (state?.phase !== "speaking") endCall();
        return;
      }
      if (liveMode) {
        liveMode = false;
        liveClient?.close();
        liveClient = null;
      }
      speakFarewell(event.payload);
    },
  });
}

/** The bot's own goodbye: the last thing this call says before the speaker goes idle. */
function speakFarewell(payload: Record<string, unknown>) {
  if (!state) return;
  const farewell = typeof payload.farewell === "string" ? payload.farewell.trim() : "";
  const messageId = typeof payload.messageId === "string" ? payload.messageId : undefined;
  if (messageId) spokenMessageIds.add(messageId);
  // A reply still being said, as it is written or after it landed, ends before the goodbye.
  const afterReply = streamRunId !== null || speaker.isSpeaking();
  sealStream();
  // Nothing to say: hang up instead of waiting out the fallback.
  if (!farewell) {
    endCall();
    return;
  }
  awaitingReply = false;
  set({ exchanges: [...state.exchanges, { role: "bot", text: farewell }], heard: "" });
  spokenMemory.remember(farewell);
  const options = { botId: state.botId, messageId, callId, spaceId: callSpaceId, deviceVoice };
  void (afterReply ? speaker.queue(farewell, options) : speaker.speak(farewell, options));
}

export async function answerCallApproval(approval: CallApproval, answer: CardAnswer["answer"]) {
  if (!identity || state?.approval !== approval) throw new Error(t`Could not submit this answer`);
  const { botId } = state;
  const { runId, messageId } = approval;
  const { approvalEffectId } = approval.block;
  const previous = { callId, approvalRunId, awaitingReply };
  // The feed can deliver the reply before the tap returns, even before the caller speaks.
  spokenMessageIds.add(messageId);
  approvalRunId = runId;
  awaitingReply = true;
  const client = callRpc;
  const request = callThread.run((expectedThreadId) =>
    client.threads.answer({ botId, expectedThreadId, runId, messageId, approvalEffectId, answer }),
  );
  try {
    await request.finally(callSends.track(callId, request));
  } catch (error) {
    if (callId === previous.callId && approvalRunId === runId && awaitingReply) {
      ({ approvalRunId, awaitingReply } = previous);
    }
    throw error;
  }
}

function commit(next: ThreadSnapshot | null) {
  if (!next) return null;
  callThread.recordThreadId(next.threadId);
  recordFinishedRuns(thread, next, finishedRunIds);
  thread = next;
  const approval = pendingApproval(next, identity);
  if (!sameCallApproval(state?.approval, approval)) set({ approval });
  reactToThread();
  return next;
}

/** The tail of playback reaches the microphone after the audio element ends. */
function guardThenListen() {
  // Device recognition can run through playback. Automatic transcription may still be
  // flushing a closed recorder, so micOpen does not let it skip the quiet gap.
  if (micOpen && !autoLanguage) {
    void listen();
    return;
  }
  if (guardTimer) clearTimeout(guardTimer);
  guardTimer = setTimeout(() => {
    guardTimer = null;
    void listen();
  }, CALL_ECHO_GUARD_MS);
}

async function listen() {
  if (!state) return;
  // A reply still preparing or playing owns the audio session, including the farewell.
  if (speaker.isSpeaking()) return;
  // The caller said goodbye: every path back to listening hangs up instead.
  if (ending.hangsUpAfterReply()) {
    endCall();
    return;
  }
  // A guard is already counting down the quiet gap; it calls back here when it ends.
  if (guardTimer || (autoLanguage && replyStillWritten())) return;
  const final = pendingTranscript;
  pendingTranscript = undefined;
  set({ phase: "listening", heard: "" });
  speaker.stop();
  if (state.muted || pendingCallSecretAsk(thread)) {
    dictation.stop("cancel");
    micOpen = false;
    return;
  }
  if (final !== undefined) {
    await handleTranscript(final);
    return;
  }
  await openMic();
}

/** Starts dictation unless it is already running, muted, or waiting on a typed secret. */
async function openMic() {
  if (!state || micOpen || state.muted || pendingCallSecretAsk(thread)) return;
  // A choice made mid-call applies from the next turn: a recording under way keeps its mode.
  autoLanguage = chosenAutoLanguage;
  if (autoLanguage) {
    if (state.phase === "speaking" || replyStillWritten()) return;
  } else if (state.phase === "speaking" && usesServerDictation(transcribe)) return;
  micOpen = true;
  try {
    await dictation.listen({
      mode: "endpoint",
      deviceLanguage,
      callId,
      spaceId: callSpaceId,
      transcribe,
      ...(autoLanguage ? { autoLanguage } : {}),
      onFinal: (text) => void handleTranscript(text),
    });
  } catch (error) {
    micOpen = false;
    reportClientError(error, "voice.microphone");
    set({ caption: errorText(error, t`Microphone failed`) });
  }
}

async function handleTranscript(text: string) {
  if (!state) return;
  // Dictation stopped itself to deliver this final.
  micOpen = false;
  if (!text.trim()) {
    // Between sentences of a reply still being written the turn stays the bot's.
    if (replyStillWritten()) void openMic();
    else void listen();
    return;
  }
  // A completed automatic transcript belongs to the next turn, not the reply being read.
  if (autoLanguage && (state.phase === "speaking" || guardTimer || replyStillWritten())) {
    pendingTranscript = text;
    return;
  }
  if (state.phase === "speaking" || replyStillWritten()) {
    if (!isCallBargeIn(text)) {
      set({ heard: "" });
      void openMic();
      return;
    }
    // The caller talked over the reply: cut the audio, and never resume that message.
    bargedIn = true;
    speaker.stop();
    sealStream();
    set({ phase: "thinking", caption: "" });
  }
  dictation.stop("submit");
  // The microphone caught the reply, not the caller: drop it and keep listening.
  if (spokenMemory.isEcho(text)) {
    set({ heard: "" });
    void listen();
    return;
  }
  // The caller's turn: a reply said as it was written ended with it.
  streamRunId = null;
  const turn = callTurn(thread, text);
  if (turn.kind === "enter_code") {
    set({ heard: "", caption: t`Hang up, then enter the code on screen.` });
    return;
  }
  const { botId, exchanges } = state;
  // Captured now: a call started while this is in flight must not re-attach the new feed
  // or commit this turn onto it. The same bot can be called again, so the bot id is not enough.
  const callFeed = feed;
  const turnCallId = callId;
  const client = callRpc;
  const closing = isFarewell(text);
  // An approval is only answered on screen, next to its details; a spoken reply would be refused.
  if (turn.kind === "approve_on_screen") {
    // The caption covers a card the call never read; once tapped, it must not pass for the reply.
    spokenMessageIds.add(turn.messageId);
    approvalRunId = turn.runId;
    awaitingReply = true;
    if (closing) ending.callerSaidGoodbye(false);
    set({ heard: "", caption: state.approval ? "" : t`Approve or deny it on screen.` });
    void listen();
    return;
  }
  approvalRunId = null;
  followUpRunId = turn.kind === "follow_up" ? thread?.run?.id : undefined;
  awaitedRunId = turn.kind === "answer" ? turn.runId : null;
  awaitingReply = true;
  set({ heard: text, phase: "thinking", exchanges: [...exchanges, { role: "user", text }] });
  if (closing) ending.callerSaidGoodbye(true);
  let releasePendingSend: () => void = () => undefined;
  try {
    const clientNonce = callClientNonce(turnCallId);
    const sendRequest = callThread.run<CallTurnReceipt>((expectedThreadId) =>
      turn.kind === "answer"
        ? client.threads.answer({
            botId,
            runId: turn.runId,
            messageId: turn.messageId,
            answer: turn.answer,
            clientNonce,
            expectedThreadId,
          })
        : turn.kind === "follow_up"
          ? client.threads.followUp({ botId, text, clientNonce, expectedThreadId })
          : client.threads.send({ botId, clientNonce, text, expectedThreadId }),
    );
    releasePendingSend = callSends.track(turnCallId, sendRequest);
    const receipt = await sendRequest;
    if (!state || state.botId !== botId || callId !== turnCallId) return;
    if ("runId" in receipt) awaitedRunId = receipt.runId ?? null;
  } catch (error) {
    // The call guard already ended a call whose chat moved.
    if (!state || state.botId !== botId || callId !== turnCallId || isChatMovedError(error)) return;
    awaitingReply = false;
    set({ caption: errorText(error, t`Could not send that`) });
    void listen();
    return;
  } finally {
    releasePendingSend();
  }
  if (!state || state.botId !== botId || callId !== turnCallId) return;
  try {
    await callFeed?.load();
  } catch (error) {
    if (!state || state.botId !== botId || callId !== turnCallId) return;
    awaitingReply = false;
    set({ caption: errorText(error, t`Could not send that`) });
    void listen();
  }
}

/** Speak the latest reply, leaving tool activity to the call card. */
function reactToThread() {
  // Nothing is spoken before the call picks up, during a live realtime session, or over the bot's opening.
  if (!state || liveMode || state.phase === "ringing" || openingPending) return;
  // The bot already said goodbye: neither its marker nor the work it files after it is spoken.
  if (ending.current.kind === "bot_ended") return;
  if (pendingCallSecretAsk(thread)) {
    pendingTranscript = undefined;
    dictation.stop("cancel");
    micOpen = false;
    set({ heard: "" });
  }
  // A turn sent back to listening mid-flight must not drop the reply it is waiting for.
  if (state.phase === "listening" && !awaitingReply) return;
  const { botId } = state;
  const replyRunId = approvalRunId ?? awaitedRunId;
  speakAsWritten(replyRunId, thread?.messages ?? []);
  const lastBot = latestCallReply(thread, replyRunId);
  if (lastBot && !spokenMessageIds.has(lastBot.id) && replyFinished(thread, lastBot)) {
    const text = speechFromBlocks(lastBot.blocks);
    const ask = lastBot.blocks.find((block) => block.kind === "ask" && block.status !== "answered");
    const secretAsk = ask && isSecretAskBlock(ask);
    const approvalAsk = ask && isApprovalAskBlock(ask);
    if (text) {
      // Never spoken again, interrupted or not.
      spokenMessageIds.add(lastBot.id);
      // An approval is answered on screen, which sends no turn: keep waiting for the reply
      // its run writes next.
      approvalRunId = approvalAsk ? (lastBot.runId ?? null) : null;
      awaitingReply = approvalRunId !== null;
      // What was already said while the run wrote it is not said again.
      const streamed = Boolean(lastBot.runId && lastBot.runId === streamRunId);
      if (streamed) streamRunId = null;
      const rest = lastBot.runId ? replySpeech.finish(lastBot.runId, text, lastBot.id) : text;
      // What still plays of it is this message now, so tapping the message stops it.
      if (streamed) speaker.relabel(lastBot.id);
      set({
        heard: "",
        ...(rest ? { exchanges: withBotSpeech(state.exchanges, rest, streamed) } : {}),
      });
      spokenMemory.remember(text);
      const instruction = secretAsk
        ? t`Hang up first, then enter the code on screen.`
        : approvalAsk
          ? t`Approve or deny it on screen.`
          : ask
            ? t`Say yes or no, or answer in a sentence.`
            : "";
      const said = instruction ? (rest ? thenSay(rest, instruction) : instruction) : rest;
      const options = { botId, messageId: lastBot.id, callId, spaceId: callSpaceId, deviceVoice };
      // The rest follows the sentences still playing; with nothing left, the turn ends once
      // they have played.
      if (liveMode) return;
      if (!said) {
        if (!speaker.isSpeaking()) guardThenListen();
      } else if (streamed) void speaker.queue(said, options);
      else void speaker.speak(said, options);
      return;
    }
    if (!isRunWorking(thread?.run?.status)) {
      spokenMessageIds.add(lastBot.id);
      awaitingReply = false;
      finishTurnWithoutReply();
    }
  }
  const failed = failedCallTurn(thread, callId, replyRunId, followUpRunId);
  if (awaitingReply && (failed || (replyRunId && finishedRunIds.has(replyRunId)))) {
    awaitingReply = false;
    approvalRunId = null;
    awaitedRunId = null;
    if (failed) {
      const text = callFailureSpeech(failed.error);
      streamRunId = null;
      spokenMemory.remember(text);
      set({ heard: "", caption: text, exchanges: withBotSpeech(state.exchanges, text, false) });
      void speaker.speak(text, { botId, callId, spaceId: callSpaceId, deviceVoice });
      return;
    }
    set({ caption: errorText(undefined) });
    finishTurnWithoutReply();
  }
}

function finishTurnWithoutReply() {
  if (!autoLanguage || streamRunId === null) {
    void listen();
    return;
  }
  streamRunId = null;
  if (!speaker.isSpeaking()) guardThenListen();
}

/**
 * Says each finished sentence of the reply while its run is still writing it, when the server
 * marks that text as the reply. Without the mark, the reply is said once it is whole.
 */
function speakAsWritten(runId: string | null, messages: readonly ThreadMessage[]) {
  if (!state || !runId || !awaitingReply || !runStillWorking(thread, runId, finishedRunIds)) return;
  const sentences = replySpeech.take(messages, runId);
  if (!sentences) return;
  const continues = streamRunId === runId;
  streamRunId = runId;
  set({ exchanges: withBotSpeech(state.exchanges, sentences, continues), heard: "" });
  spokenMemory.remember(sentences);
  // Until the reply lands as a message, the live message on screen is what is being read.
  void speaker
    .queue(sentences, {
      botId: state.botId,
      messageId: progressMessageId({ runId }),
      callId,
      spaceId: callSpaceId,
      deviceVoice,
    })
    .then(() => {
      // A failed clip may have gone unheard: the finished reply is said whole instead.
      if (speaker.state.error) replySpeech.forget(runId);
    });
}

/** The caller cut in: nothing more of the reply being written is said until it is whole. */
function sealStream() {
  if (streamRunId) replySpeech.seal(thread?.messages ?? [], streamRunId);
  streamRunId = null;
}

/** A reply is being said as it is written, and its run is still writing it. */
function replyStillWritten() {
  return streamRunId !== null && runStillWorking(thread, streamRunId, finishedRunIds);
}
