import { t } from "@lingui/core/macro";
import type { VoiceTiming } from "@rakazo/contracts";
import {
  ACTIVE_RUN_STATUSES,
  abortableDelay,
  createCallThreadGuard,
  isRetryableError,
  latestSpokenCallReply,
  recognitionLocaleTag,
  reduceThreadSnapshot,
  retryDelayMs,
  speechFromBlocks,
  voiceTiming,
} from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { Alert, Platform } from "react-native";
import type { ApiRequestContext } from "../api/api";
import { captureApiRequestContext, rpc } from "../api/api";
import { subscribeThread } from "../api/api-live";
import type { MobileMessage, MobileSnapshot } from "../api/mobile-types";
import { currentSessionGeneration } from "../api/session";
import { deviceLanguage, getActiveUiLocale } from "../i18n/i18n";
import type { DictationGiveUp } from "../voice/dictation";
import * as dictation from "../voice/dictation";
import {
  createSpeechOwner,
  ensureVoiceConsent,
  queueSpeech,
  setCallAudio,
  speakText,
  stopSpeaking,
} from "../voice/voice";
import type { VoiceClip } from "../voice/voice-clip";
import { microphonePermission, recordClip, transcribeClip } from "../voice/voice-clip";
import type { CallCue } from "./call-sounds";
import {
  loadCallSoundsEnabled,
  playCallCue,
  preloadWaitSound,
  releaseWaitSound,
  startWaitSound,
  stopWaitSound,
} from "./call-sounds";
import type {
  LiveVoiceClient,
  MobileLiveVoiceHost,
  NativeLiveAudioModule,
} from "./live-voice-client";
import { startMobileLiveVoiceSession } from "./live-voice-client";

/** What one microphone session reports back: a running guess, then the finished turn. */
export type DictationHandlers = {
  onInterim: (text: string) => void;
  onFinal: (text: string) => void;
  onGiveUp: (reason: DictationGiveUp) => void;
};

/** Everything that touches the device or the server, so the loop stays testable. */
export type CallDeps = {
  /** On-device dictation for one turn. False when the device cannot recognise speech. */
  dictate: (handlers: DictationHandlers, signal: AbortSignal) => Promise<boolean>;
  /**
   * Fallback when the device cannot: record a clip and send it to the voice provider. Asks for
   * voice data sharing first, so it can throw AiConsentBlocked before the microphone opens.
   */
  record: (signal: AbortSignal) => Promise<VoiceClip | null>;
  transcribe: (clip: VoiceClip, signal: AbortSignal) => Promise<string>;
  /** Resolves with the run the message started, so only that run's reply is spoken. */
  send: (botId: string, text: string, clientNonce: string) => Promise<string | undefined>;
  /** Answers the open question the bot's waiting run asked. */
  answer: (
    botId: string,
    ask: { runId: string; messageId: string; answer: string },
    clientNonce: string,
  ) => Promise<void>;
  /** Steers the run that is still working. */
  followUp: (botId: string, text: string, clientNonce: string) => Promise<void>;
  finishTurnTiming?: () => void;
  /** Tells the server the caller hung up, so it files the call marker and the wrap-up run. */
  endCall: (botId: string, callId: string, durationSeconds: number) => Promise<void>;
  /** Says `text` immediately, or queues it after the current sentence during a streamed reply. */
  speak: (botId: string, text: string, queue?: boolean) => Promise<void>;
  /** Cuts the reply off when the call ends. */
  stopSpeaking: () => void;
  /** The opening cue as the call starts, the closing one once the caller's turn is heard. */
  cue: (cue: CallCue) => Promise<void>;
  audio: (active: boolean) => Promise<void>;
  /** The soft sound while the bot works on a turn: loaded at call start, freed at hang-up. */
  waitSound: (action: "preload" | "start" | "stop" | "release") => void;
  watch: (
    botId: string,
    onReply: (messageId: string, text: string, runId?: string) => void,
    onCallEnded: (ended: CallEnded) => void,
    /** Every thread update, with any reply delivered just after it. */
    onThread: (thread: MobileSnapshot, nextReply?: MobileMessage) => void,
  ) => () => void;
  /** Opens a full-duplex live speech-to-speech session when supported by the native build. */
  startLive?: (host: MobileLiveVoiceHost) => LiveVoiceClient;
  /** Says why a live call is over, once its screen has closed. */
  showError: (message: string) => void;
};

/** What the bot's own `end_call` carries: the call it ends and the goodbye to speak. */
export type CallEnded = { callId?: string; farewell?: string };

async function loadNativeLiveAudio(): Promise<NativeLiveAudioModule | null> {
  if (typeof WebSocket === "undefined") return null;
  const { requireOptionalNativeModule } = await import("expo-modules-core");
  return requireOptionalNativeModule<NativeLiveAudioModule>("RakazoLiveAudio");
}

/** A call that cannot reach the microphone or the server this many turns in a row hangs up. */
export const MAX_TURN_FAILURES = 3;

/** A dropped live feed is reconnected from the last seq it saw, backing off as it retries. */
const FEED_RETRY_MIN_MS = 250;
const FEED_RETRY_MAX_MS = 5_000;

/** The call a set of production deps serves, and how they hand a lost call back to the session. */
export type CallDepsContext = {
  callId: string;
  /** Whether the turn being transcribed asks the provider to detect its language. */
  autoLanguage: () => boolean;
  /** The session the call started in: a late request fails instead of going out with a newer one. */
  generation: number;
  requestContext?: ApiRequestContext;
  deviceOnly?: boolean;
  /** The server rejected the call's session; `own` tells whether these deps still serve the call. */
  onUnauthorized: (own: CallDeps) => void;
  /** The live feed cannot go on: the call hangs up from the caller's side. */
  onFeedLost: () => void;
  /** The chat the call was placed from, when the caller knew it. */
  threadId?: string;
};

export function productionDeps({
  callId: sessionCallId,
  autoLanguage,
  generation,
  deviceOnly,
  requestContext,
  onUnauthorized,
  onFeedLost,
  threadId,
}: CallDepsContext): CallDeps {
  // One owner per call: its hang-up stops only its own speech, never
  // unrelated read-aloud that has since replaced it.
  const speechOwner = createSpeechOwner();
  const callContext = async () => {
    const context = requestContext ?? (await captureApiRequestContext());
    if (context.sessionGeneration !== generation || currentSessionGeneration() !== generation)
      throw new Error(t`Something went wrong. Try again.`);
    return context;
  };
  const reportTiming = (event: VoiceTiming) => {
    const surface = Platform.OS;
    if (
      (surface !== "ios" && surface !== "android") ||
      !requestContext ||
      currentSessionGeneration() !== generation
    )
      return;
    void bestEffort(
      "report voice timing",
      rpc(
        "analytics/voiceTiming",
        { ...event, surface },
        { requestContext, skipSpaceAuthRecovery: true },
      ),
    );
  };
  let attemptedLive = false;
  let turn: ReturnType<typeof voiceTiming> | undefined;
  let onPlaybackStart: (() => void) | undefined;
  // The server rejected this call's session: stop listening instead of opening the
  // microphone for another turn. The next ordinary request handles the sign-out.
  const sendTurn = async <T>(request: Promise<T>): Promise<T> => {
    turn?.finish("superseded");
    const current = voiceTiming(attemptedLive ? "fallback" : "regular", reportTiming);
    turn = current;
    onPlaybackStart = () => {
      current.mark("playbackStartMs");
      current.finish("playing");
    };
    try {
      return await request;
    } catch (error) {
      current.finish("error");
      if ((error as { status?: unknown }).status === 401) onUnauthorized(own);
      throw error;
    }
  };
  const threadGuard = createCallThreadGuard({ threadId, onFeedLost });
  const own: CallDeps = {
    dictate: dictateTurn,
    record: async (signal) => {
      await ensureVoiceConsent(await callContext());
      return recordClip(signal);
    },
    transcribe: async (clip, signal) =>
      transcribeClip(clip, signal, await callContext(), {
        callId: sessionCallId,
        autoLanguage: autoLanguage(),
      }),
    send: (botId, text, clientNonce) =>
      sendTurn(
        callContext().then(async (requestContext) => {
          const sent = await threadGuard.run((expectedThreadId) =>
            rpc("threads/send", { botId, clientNonce, text, expectedThreadId }, { requestContext }),
          );
          return sent.runId;
        }),
      ),
    answer: (botId, ask, clientNonce) =>
      sendTurn(
        callContext().then(async (requestContext) => {
          await threadGuard.run((expectedThreadId) =>
            rpc(
              "threads/answer",
              { botId, ...ask, clientNonce, expectedThreadId },
              { requestContext },
            ),
          );
        }),
      ),
    followUp: (botId, text, clientNonce) =>
      sendTurn(
        callContext().then(async (requestContext) => {
          await threadGuard.run((expectedThreadId) =>
            rpc(
              "threads/followUp",
              { botId, text, clientNonce, expectedThreadId },
              { requestContext },
            ),
          );
        }),
      ),
    finishTurnTiming: () => turn?.finish("ended"),
    endCall: async (botId, callId, durationSeconds) => {
      await rpc(
        "threads/endCall",
        { botId, callId, durationSeconds },
        { requestContext: await callContext() },
      );
    },
    speak: (botId, text, queue) => {
      const current = turn;
      current?.mark("replyReadyMs");
      return speakReply(
        text,
        {
          botId,
          owner: speechOwner,
          callId: sessionCallId,
          requestContext,
          deviceOnly,
          onPlaybackStart,
        },
        queue,
      ).catch((error) => {
        if (!queue) current?.finish("error");
        throw error;
      });
    },
    stopSpeaking: () => stopSpeaking(speechOwner),
    audio: setCallAudio,
    cue: playCallCue,
    waitSound: (action) => {
      if (action === "start") void bestEffort("start call wait sound", startWaitSound());
      else if (action === "stop") stopWaitSound();
      else if (action === "preload") void bestEffort("preload call wait sound", preloadWaitSound());
      else releaseWaitSound();
    },
    watch: (botId, onReply, onEnded, onThread) =>
      watchReplies(
        botId,
        sessionCallId,
        {
          onReply,
          onEnded,
          onThread: (thread, reply) => {
            threadGuard.recordThreadId(thread.threadId);
            onThread(thread, reply);
          },
          onFeedLost,
        },
        requestContext,
      ),
    startLive: (host) => {
      attemptedLive = true;
      return startMobileLiveVoiceSession(host, {
        reportTiming,
        loadNative: loadNativeLiveAudio,
        warmMicrophone: Platform.OS === "ios",
        restartStalledCapture: Platform.OS === "ios",
        ensureConsent: (context) => ensureVoiceConsent(context, undefined, undefined, "live"),
        requestMicPermission: microphonePermission,
        callSoundsEnabled: loadCallSoundsEnabled,
      });
    },
    showError: (message) => Alert.alert(message),
  };
  return own;
}

/** The device's own speech recognition, which works with a speak-only voice provider. */
async function dictateTurn(handlers: DictationHandlers, signal: AbortSignal): Promise<boolean> {
  if (!(await dictation.available())) return false;
  const lang = recognitionLocaleTag(getActiveUiLocale(), await deviceLanguage());
  await dictation.listen({ ...handlers, signal, lang, call: true });
  return true;
}

async function speakReply(
  text: string,
  options: Parameters<typeof speakText>[1],
  queue = false,
): Promise<void> {
  const say = queue ? queueSpeech : speakText;
  if (!(await say(text, options))) {
    throw new Error(t`Add a voice provider in Voice settings.`);
  }
}

/** Live feed for the bot on the call, independent of whichever thread is on screen. */
function watchReplies(
  botId: string,
  watchedCallId: string,
  feed: {
    onReply: (messageId: string, text: string, runId?: string) => void;
    onEnded: (ended: CallEnded) => void;
    onThread: (thread: MobileSnapshot, nextReply?: MobileMessage) => void;
    onFeedLost: () => void;
  },
  requestContext?: ApiRequestContext,
): () => void {
  const { onReply: onNewReply, onEnded, onThread, onFeedLost } = feed;
  const controller = new AbortController();
  const follow = async () => {
    let snapshot: MobileSnapshot | null = null;
    let lastSeen: string | null = null;
    let cursor = 0;
    let retry = FEED_RETRY_MIN_MS;
    let failure: unknown;
    let firstLoadFailures = 0;
    // The stream returns on an idle timeout as well as on a real failure, and a call
    // outlives both: pick it back up from the last seq until the caller hangs up. The
    // first snapshot is loaded in here too, so a failed load retries instead of
    // leaving the call with an open microphone and no feed.
    while (!controller.signal.aborted) {
      try {
        if (!snapshot) {
          snapshot = await rpc(
            "threads/get",
            { botId },
            { signal: controller.signal, requestContext },
          );
          lastSeen = latestSpokenCallReply(snapshot.messages, watchedCallId)?.id ?? null;
          cursor = snapshot.cursor ?? 0;
          onThread(snapshot);
        }
        await subscribeThread(
          { botId },
          cursor,
          (event) => {
            if (typeof event.seq === "number") cursor = event.seq;
            if (event.type === "thread.call.ended") {
              onEnded({
                callId: asText(event.payload?.callId),
                farewell: asText(event.payload?.farewell),
              });
              return;
            }
            const previous = snapshot;
            snapshot = reduceThreadSnapshot(snapshot, event) ?? snapshot;
            if (!snapshot) return;
            const message = latestSpokenCallReply(snapshot.messages, watchedCallId);
            // Wait for this reply's run, which can be behind another active run.
            const run = snapshot.activeRuns?.find((active) => active.id === message?.runId);
            const ownRun =
              run ?? (!message?.runId || snapshot.run?.id === message.runId ? snapshot.run : null);
            const reply =
              message &&
              message.id !== lastSeen &&
              !ACTIVE_RUN_STATUSES.some((status) => status === ownRun?.status)
                ? message
                : undefined;
            if (snapshot !== previous) onThread(snapshot, reply);
            if (!reply) return;
            lastSeen = reply.id;
            onNewReply(reply.id, speechFromBlocks(reply.blocks).trim(), reply.runId);
          },
          controller.signal,
          requestContext,
        );
        retry = FEED_RETRY_MIN_MS;
        failure = undefined;
      } catch (error) {
        if (controller.signal.aborted) return;
        // A 4xx other than 408/429 is the server's answer; asking again only polls it. The
        // call cannot go on without the feed, whether or not a snapshot is already on screen:
        // hang it up, from the caller's side so the server is told. A first load that keeps
        // failing ends it too, after as many tries as a run of failed turns.
        const giveUp =
          !isRetryableError(error) || (!snapshot && ++firstLoadFailures >= MAX_TURN_FAILURES);
        if (giveUp) {
          onFeedLost();
          return;
        }
        retry = Math.min(FEED_RETRY_MAX_MS, retry * 2);
        failure = error;
      }
      if (controller.signal.aborted) return;
      await abortableDelay(retryDelayMs(failure, retry), controller.signal);
    }
  };
  void bestEffort("follow the call's live reply feed", follow());
  return () => controller.abort();
}

function asText(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
