import { t } from "@lingui/core/macro";
import type { SettingsScope } from "@rakazo/contracts";
import type { SpeechFeed } from "@rakazo/core";
import {
  bytesToBase64,
  createSpeechFeed,
  ensureAiDataConsent,
  readVoiceAudio,
  readVoiceError,
  requestDeadline,
  toUtterances,
  VOICE_RESPONSE_TIMEOUT_MS,
  withAbort,
} from "@rakazo/core";
import { createAudioPlayer, setAudioModeAsync, setIsAudioActiveAsync } from "expo-audio";
import { File, Paths } from "expo-file-system";
import type * as ExpoSpeech from "expo-speech";
import { Platform } from "react-native";
import type { ApiRequestContext } from "../api/api";
import {
  aiConsentCoalesceKey,
  allowPromptedAiConsent,
  captureApiRequestContext,
  rpc,
} from "../api/api";
import { subscribeConfirmedSpaceSwitch } from "../api/api-server";
import { fetchServer } from "../api/server-headers";
import { subscribeSessionGeneration } from "../api/session";
import { errorText, voiceAccountErrorText } from "../api/user-error";
import { loadSpeechRate, speechRate, subscribeSpeechRate } from "../calls/speech-rate-preference";
import { promptAiConsent } from "../settings/ai-consent";
import { botVoiceChoices, voiceForBot } from "./bot-voices";
import { loadExpoSpeech, speakOneUtterance } from "./device-speech";
import { loadDeviceVoiceEnabled, subscribeDeviceVoiceChoice } from "./device-voice";

/** Who is speaking, for the dock: it is mounted outside any one thread's bot list. */
export type PlaybackSpeaker = { name?: string; color?: string };
/** Who started a speech, so their Stop call reaches only their own playback. */
export type SpeechOwner = symbol;

/** A unique owner for the speech one surface is about to start, e.g. the current call. */
export function createSpeechOwner(): SpeechOwner {
  return Symbol("SpeechOwner");
}

type SpeechOptions = {
  deviceOnly?: boolean;
  callId?: string;
  requestContext?: ApiRequestContext;
  /** Which copy of the voice settings to use; omitted means whichever applies in the space. */
  scope?: SettingsScope;
  voiceId?: string;
  botId?: string;
  messageId?: string;
  speaker?: PlaybackSpeaker;
  /** Tags this speech for its starter, so stopSpeaking(owner) cuts only this playback. */
  owner?: SpeechOwner;
};

// Playback status lets a persistent mini-player show and control what's speaking, without every
// screen re-deriving state from the speak calls below.

export type VoicePlaybackStatus = "idle" | "playing" | "paused";
export type VoicePlaybackState = {
  status: VoicePlaybackStatus;
  botId?: string;
  /** The thread message this clip was spoken from, when playback started from one. */
  messageId?: string;
  /** Set when playback belongs to an active voice call (already shown by CallCard). */
  callId?: string;
  /** False when the active engine (Android on-device voice) can only stop, not pause. */
  canPause: boolean;
  speaker?: PlaybackSpeaker;
};
type VoiceControl = { pause(): void; resume(): void; stop(): void };

const IDLE_PLAYBACK: VoicePlaybackState = { status: "idle", canPause: false };
let playback: VoicePlaybackState = IDLE_PLAYBACK;
let activeControl: VoiceControl | null = null;
const playbackListeners = new Set<() => void>();

// The speaker is remembered per bot rather than threaded through every state
// change below: pause, resume and the device-voice path all rebuild the state.
let announcedSpeaker: { botId: string; speaker: PlaybackSpeaker } | undefined;

function playbackState(
  status: Exclude<VoicePlaybackStatus, "idle">,
  source: { botId?: string; messageId?: string; callId?: string },
  canPause: boolean,
): VoicePlaybackState {
  return {
    status,
    botId: source.botId,
    messageId: source.messageId,
    ...(source.callId ? { callId: source.callId } : {}),
    canPause,
  };
}

function setPlayback(next: VoicePlaybackState, control: VoiceControl | null) {
  playback =
    next.botId && announcedSpeaker?.botId === next.botId
      ? { ...next, speaker: announcedSpeaker.speaker }
      : next;
  activeControl = control;
  for (const listener of playbackListeners) listener();
}

export function getVoicePlaybackState(): VoicePlaybackState {
  return playback;
}

export function subscribeVoicePlayback(listener: () => void): () => void {
  playbackListeners.add(listener);
  return () => playbackListeners.delete(listener);
}

export function pauseVoicePlayback(): void {
  activeControl?.pause();
}

export function resumeVoicePlayback(): void {
  activeControl?.resume();
}

export function stopVoicePlayback(): void {
  // Bump even when nothing is audible yet. The next queued message may already
  // be preparing, with no player for Stop to reach.
  playbackEpoch += 1;
  speechQueue = [];
  activeControl?.stop();
}

/** Cuts the reply off mid-sentence, for a caller who talked over it. */
export function stopSpeaking(owner?: SpeechOwner): void {
  // An owner's stop reaches only its own speech: a hang-up must not cut unrelated
  // playback that has since replaced it.
  if (owner !== undefined && activeSpeechOwner !== owner) return;
  stopVoicePlayback();
}

// A sign-out, account switch or server switch ends playback: the rest of the
// queue belongs to the session that started it, and the next session must
// neither hear it nor see its speaker in the dock.
subscribeSessionGeneration(() => {
  stopVoicePlayback();
  announcedSpeaker = undefined;
});

// A confirmed switch to another Space or organization ends playback the same
// way: the rest of the queue belongs to the conversation being left, and the
// next Space must neither hear it nor see its speaker in the dock.
subscribeConfirmedSpaceSwitch(() => {
  stopVoicePlayback();
  announcedSpeaker = undefined;
});

const READ_ALOUD_AUDIO = {
  playsInSilentMode: true,
  interruptionMode: "mixWithOthers",
  shouldPlayInBackground: true,
} as const;

const CALL_AUDIO = {
  playsInSilentMode: true,
  interruptionMode: "mixWithOthers",
  allowsRecording: true,
  shouldPlayInBackground: true,
} as const;

const DICTATION_AUDIO = { playsInSilentMode: true, allowsRecording: true } as const;

let audioDisabled = false;
let onCall = false;
/** The earpiece route last applied to the call in progress; each call starts on the loudspeaker. */
let callEarpiece = false;
/** Counts calls, so a route change from a call that ended never touches the next one. */
let callGeneration = 0;
/** Counts route changes, so only the newest one applies. */
let routeRequest = 0;
let dictating = false;
let audioModeChange: Promise<void> = Promise.resolve();

function changeAudioMode(change: () => Promise<void>): Promise<void> {
  const next = audioModeChange.then(change);
  audioModeChange = next.catch(() => undefined);
  return next;
}

/** Shared by read-aloud (including iOS on-device speech) and attachment playback. */
export function enterReadAloudAudio(): Promise<void> {
  return changeAudioMode(async () => {
    await activateAudio();
    if (!onCall && !dictating) await setAudioModeAsync(READ_ALOUD_AUDIO);
  });
}

async function activateAudio(): Promise<void> {
  if (!audioDisabled) return;
  await setIsAudioActiveAsync(true);
  audioDisabled = false;
}

async function releaseAudio(): Promise<void> {
  // This API also disables future players until explicitly enabled again.
  audioDisabled = true;
  await setIsAudioActiveAsync(false);
}

export function activateVoiceAudio(): Promise<void> {
  return changeAudioMode(activateAudio);
}

export function callAudioActive(): boolean {
  return onCall;
}

export function setCallAudio(active: boolean): Promise<void> {
  onCall = active;
  if (!active) {
    callEarpiece = false;
    callGeneration += 1;
  }
  return changeAudioMode(async () => {
    if (onCall !== active) return;
    if (active) {
      await activateAudio();
      await setAudioModeAsync({ ...CALL_AUDIO, shouldRouteThroughEarpiece: callEarpiece });
      return;
    }
    if (dictating) {
      await activateAudio();
      await setAudioModeAsync(DICTATION_AUDIO);
      return;
    }
    await setAudioModeAsync(READ_ALOUD_AUDIO);
    if (Platform.OS === "ios" && !onCall && playback.status === "idle") {
      await releaseAudio();
    }
  });
}

/** Routes the call in progress to the earpiece or the loudspeaker; it counts once it applies. */
export function setCallEarpiece(earpiece: boolean): Promise<void> {
  if (!onCall) return Promise.resolve();
  const generation = callGeneration;
  const request = ++routeRequest;
  return changeAudioMode(async () => {
    if (!onCall || generation !== callGeneration || request !== routeRequest) return;
    await setAudioModeAsync({ ...CALL_AUDIO, shouldRouteThroughEarpiece: earpiece });
    if (generation === callGeneration) callEarpiece = earpiece;
  });
}

export function setDictationAudio(active: boolean): Promise<void> {
  dictating = active;
  return changeAudioMode(async () => {
    if (onCall || dictating !== active) return;
    if (active) {
      await activateAudio();
      await setAudioModeAsync(DICTATION_AUDIO);
      return;
    }
    await setAudioModeAsync({ ...READ_ALOUD_AUDIO, allowsRecording: false });
    if (Platform.OS === "ios" && playback.status === "idle") await releaseAudio();
  });
}

// Queued playback runs speakText one call at a time, so a single Stop always reaches whatever is
// actually playing right now.

export type SpeechQueueItem = SpeechOptions & { text: string };

let speechQueue: SpeechQueueItem[] = [];
/** Invalidates in-flight speak calls. Stop and a new speak or queue each bump it. */
let playbackEpoch = 0;
/** The owner of the speech holding the current epoch, replaced as each new speech begins. */
let activeSpeechOwner: SpeechOwner | undefined;

function isCurrentSpeech(epoch: number): boolean {
  return epoch === playbackEpoch;
}

function beginSpeech(owner?: SpeechOwner): number {
  playbackEpoch += 1;
  speechQueue = [];
  // Own the epoch before the first await, so a stale owner cannot stop this preparation.
  activeSpeechOwner = owner;
  // Replacing activeControl leaves the previous player running.
  activeControl?.stop();
  return playbackEpoch;
}

function releasePlayback(epoch: number, stillOwner: boolean, keepForQueue: boolean): void {
  if (!stillOwner || !isCurrentSpeech(epoch)) return;
  // The next queued message is about to prepare. Idle here hides the dock for that gap.
  if (keepForQueue && speechQueue.length > 0) return;
  setPlayback(IDLE_PLAYBACK, null);
}

/**
 * Speaks each item in order; stops early if stopVoicePlayback() clears the
 * queue. Resolves to whether the first item was spoken, so a caller can tell
 * the user when no voice is set up.
 */
export async function speakQueue(items: SpeechQueueItem[]): Promise<boolean> {
  const epoch = beginSpeech();
  // One context for the whole queue, taken before anything plays: a queued
  // reply must never capture the server or account of a later session.
  let requestContext: ApiRequestContext | undefined;
  try {
    requestContext = await captureApiRequestContext();
  } catch (error) {
    // The session or server changed while capturing; that change already
    // stopped this queue, so this is not a "no voice is set up" outcome.
    if (!isCurrentSpeech(epoch)) return true;
    throw error;
  }
  if (!isCurrentSpeech(epoch)) return true;
  speechQueue = items.map((item) => ({
    ...item,
    requestContext: item.requestContext ?? requestContext,
  }));
  try {
    return await advanceSpeechQueue(epoch);
  } catch (error) {
    // The session change (or a newer Play or Stop) that ended this queue can
    // leave its request failing late, e.g. with the old session's revoked
    // token; the next session's screen must not hear about that. Playback
    // that still owns the epoch keeps reporting its errors.
    if (!isCurrentSpeech(epoch)) return true;
    throw error;
  }
}

async function advanceSpeechQueue(epoch: number): Promise<boolean> {
  // A newer Play or Stop owns the outcome. False would look like "no voice".
  if (!isCurrentSpeech(epoch)) return true;
  const next = speechQueue.shift();
  if (!next) return false;
  const { text, ...opts } = next;
  const spoken = await speakPrepared(text, opts, epoch);
  if (!isCurrentSpeech(epoch)) return true;
  if (spoken && speechQueue.length > 0) await advanceSpeechQueue(epoch);
  return spoken;
}

export async function speakText(text: string, opts: SpeechOptions = {}): Promise<boolean> {
  return speakPrepared(text, opts, beginSpeech(opts.owner));
}

async function speakPrepared(text: string, opts: SpeechOptions, epoch: number): Promise<boolean> {
  if (!isCurrentSpeech(epoch)) return false;
  // Each queued item owns the epoch while it prepares and plays.
  activeSpeechOwner = opts.owner;
  announcedSpeaker =
    opts.botId && opts.speaker ? { botId: opts.botId, speaker: opts.speaker } : undefined;
  // Stop has to work before a player exists. Pause stays hidden until one does.
  const prepareControl: VoiceControl = {
    pause() {},
    resume() {},
    stop() {
      setPlayback(IDLE_PLAYBACK, null);
    },
  };
  setPlayback(playbackState("playing", opts, false), prepareControl);
  try {
    let useDeviceVoice = false;
    try {
      useDeviceVoice = opts.deviceOnly || (await loadDeviceVoiceEnabled());
    } catch {
      // A read failure must not be treated as "off": that would send reply text
      // through hosted voice after the user opted for on-device only.
      useDeviceVoice = true;
    }
    if (!isCurrentSpeech(epoch)) return false;
    if (useDeviceVoice) {
      const spoken = await speakOnDevice(text, opts.botId, opts.messageId, epoch, opts.callId);
      if (!isCurrentSpeech(epoch)) return false;
      if (!spoken && playback.status !== "idle") setPlayback(IDLE_PLAYBACK, null);
      return spoken;
    }
    const requestContext = opts.requestContext ?? (await captureApiRequestContext());
    if (!isCurrentSpeech(epoch)) return false;
    await ensureVoiceConsent(requestContext, opts.scope);
    if (!isCurrentSpeech(epoch)) return false;
    const prepared = await rpc(
      "voice/prepare",
      { text, voiceId: opts.voiceId, botId: opts.botId, scope: opts.scope },
      { requestContext },
    );
    if (!isCurrentSpeech(epoch)) return false;
    if (!prepared.ready) {
      if (playback.status !== "idle") setPlayback(IDLE_PLAYBACK, null);
      return false;
    }

    const generation = startHostedSpeechSession();
    // The prepare control only owns the dock; stopping it would hide Stop.
    if (activeControl !== prepareControl) activeControl?.stop();
    if (!isCurrentSpeech(epoch)) return false;
    const session = new HostedSession(generation);
    const control: VoiceControl = {
      pause: () => {
        session.pause();
        setPlayback(playbackState("paused", opts, true), control);
      },
      resume: () => {
        session.resume();
        setPlayback(playbackState("playing", opts, true), control);
      },
      stop: () => {
        session.stop();
        setPlayback(IDLE_PLAYBACK, null);
      },
    };
    setPlayback(playbackState("playing", opts, true), control);
    const utterances = prepared.utterances;
    // Render one clip ahead; failures ride as values so an abandoned prefetch never rejects unhandled.
    type Rendered = { audio: Uint8Array; error?: never } | { audio?: never; error: unknown };
    const render = (text: string): Promise<Rendered> =>
      renderUtterance(text, opts, requestContext).then(
        (audio) => ({ audio }),
        (error: unknown) => ({ error }),
      );
    let finished = false;
    try {
      let next: Promise<Rendered> | null =
        utterances.length > 0 ? render(utterances[0] ?? "") : null;
      for (let i = 0; i < utterances.length; i += 1) {
        if (session.isStopped || !isCurrentSpeech(epoch)) break;
        const current = next;
        if (!current) break;
        const rendered = await current;
        if ("error" in rendered) throw rendered.error;
        if (session.isStopped || !isCurrentSpeech(epoch)) break;
        next = i + 1 < utterances.length ? render(utterances[i + 1] ?? "") : null;
        await playSpeechClip(rendered.audio, session);
      }
      finished = !session.isStopped && isCurrentSpeech(epoch);
    } finally {
      releasePlayback(epoch, isCurrentHostedSpeechSession(generation), finished);
    }
    return true;
  } finally {
    // A thrown or abandoned prepare must not leave the dock up. A newer Play
    // has already replaced this control.
    if (isCurrentSpeech(epoch) && activeControl === prepareControl) {
      setPlayback(IDLE_PLAYBACK, null);
    }
  }
}

/** The server has no voice to speak with. */
class NoVoice extends Error {}

type QueuedSpeech = {
  feed: SpeechFeed;
  epoch: number;
  owner?: SpeechOwner;
  control: VoiceControl;
  /** Texts pushed and not yet said. */
  pending: number;
};

let queuedSpeech: QueuedSpeech | null = null;

// A queue keeps the voice it opened with, so a new choice ends it and the next text reopens one.
subscribeDeviceVoiceChoice(() => {
  const queued = queuedSpeech;
  queuedSpeech = null;
  if (!queued) return;
  queued.feed.stop();
  if (activeControl === queued.control) setPlayback(IDLE_PLAYBACK, null);
});

/**
 * Says `text` once what the same owner queued before has been said, rendering the next clip
 * while the current one plays, so a call can say a reply sentence by sentence as the bot
 * writes it. Resolves to false when no voice is set up. Any other speech, or Stop, ends it.
 */
export async function queueSpeech(text: string, opts: SpeechOptions = {}): Promise<boolean> {
  let queued = queuedSpeech;
  if (
    !queued ||
    queued.feed.stopped ||
    queued.owner !== opts.owner ||
    !isCurrentSpeech(queued.epoch)
  ) {
    queued = openQueuedSpeech(opts);
    queuedSpeech = queued;
  }
  const { feed, epoch, control } = queued;
  queued.pending += 1;
  if (activeControl !== control) {
    setPlayback(playbackState("playing", opts, false), control);
  }
  try {
    await feed.push(text);
    return true;
  } catch (error) {
    if (error instanceof NoVoice) return false;
    // A newer Play or Stop owns the outcome, as in speakQueue.
    if (!isCurrentSpeech(epoch)) return true;
    throw error;
  } finally {
    queued.pending -= 1;
    if (queued.pending === 0 && isCurrentSpeech(epoch) && activeControl === control) {
      setPlayback(IDLE_PLAYBACK, null);
    }
  }
}

function openQueuedSpeech(opts: SpeechOptions): QueuedSpeech {
  const epoch = beginSpeech(opts.owner);
  // A read failure must not send reply text through hosted voice: see speakPrepared.
  const onDevice = opts.deviceOnly
    ? Promise.resolve(true)
    : loadDeviceVoiceEnabled().catch(() => true);
  const context = opts.requestContext
    ? Promise.resolve(opts.requestContext)
    : captureApiRequestContext();
  const session = new HostedSession(startHostedSpeechSession());
  let engine: Promise<{ Speech: typeof ExpoSpeech; voice?: string }> | undefined;
  let engineChoices = botVoiceChoices();
  // A voice picked for the bot mid-call speaks from the next utterance on.
  const deviceEngine = () => {
    if (engineChoices !== botVoiceChoices()) {
      engineChoices = botVoiceChoices();
      engine = undefined;
    }
    engine ??= loadExpoSpeech().then(async (Speech) => {
      void loadSpeechRate();
      return {
        Speech,
        voice: opts.botId ? await voiceForBot(opts.botId).catch(() => undefined) : undefined,
      };
    });
    return engine;
  };
  // The device voice plays an utterance itself; a hosted voice plays the audio rendered for it.
  const feed = createSpeechFeed<string | Uint8Array>({
    prepare: async (text, signal) => {
      if (await onDevice) return toUtterances(text);
      const prepared = await rpc(
        "voice/prepare",
        { text, voiceId: opts.voiceId, botId: opts.botId, scope: opts.scope },
        { requestContext: await context, signal },
      );
      if (!prepared.ready) throw new NoVoice();
      return prepared.utterances;
    },
    render: async (utterance, signal) =>
      (await onDevice) ? utterance : renderUtterance(utterance, opts, await context, signal),
    play: async (clip, _utterance, signal) => {
      const device = typeof clip === "string" ? await deviceEngine() : undefined;
      if (signal.aborted) return;
      const stop = () => (device ? void device.Speech.stop() : session.stop());
      signal.addEventListener("abort", stop, { once: true });
      try {
        if (typeof clip !== "string") await playSpeechClip(clip, session);
        else if (device)
          await speakOneUtterance(device.Speech, clip, device.voice, () => !signal.aborted);
      } finally {
        signal.removeEventListener("abort", stop);
      }
    },
  });
  const control: VoiceControl = {
    pause() {},
    resume() {},
    stop() {
      feed.stop();
      setPlayback(IDLE_PLAYBACK, null);
    },
  };
  return { feed, epoch, owner: opts.owner, control, pending: 0 };
}

let deviceSpeechSession = 0;

function startDeviceSpeechSession(): number {
  return ++deviceSpeechSession;
}

function isCurrentDeviceSpeechSession(session: number): boolean {
  return session === deviceSpeechSession;
}

export async function speakWithDeviceVoice(
  text: string,
  botId?: string,
  messageId?: string,
): Promise<boolean> {
  return speakOnDevice(text, botId, messageId);
}

async function speakOnDevice(
  text: string,
  botId?: string,
  messageId?: string,
  epoch?: number,
  callId?: string,
): Promise<boolean> {
  const utterances = toUtterances(text);
  if (utterances.length === 0) return false;
  const mine = epoch ?? beginSpeech();
  if (!isCurrentSpeech(mine)) return false;
  // Claim the session before importing so a newer call cannot start during
  // that await and then overlap this call's remaining chunks.
  const session = startDeviceSpeechSession();
  const Speech = await loadExpoSpeech();
  // Each bot keeps its own offline voice; without one the engine's default speaks.
  const voice = botId ? await voiceForBot(botId).catch(() => undefined) : undefined;
  void loadSpeechRate();
  if (!isCurrentDeviceSpeechSession(session) || !isCurrentSpeech(mine)) return true;
  await Speech.stop();
  await enterReadAloudAudio();
  if (!isCurrentDeviceSpeechSession(session) || !isCurrentSpeech(mine)) return true;

  // Android's TextToSpeech engine has no pause/resume, only stop; iOS's does.
  // Feature-detect rather than trust the platform alone: support has moved
  // across expo-speech versions, and a missing method must not throw here.
  const pausable = Speech as unknown as {
    pause?: () => void | Promise<void>;
    resume?: () => void | Promise<void>;
  };
  const canPause =
    Platform.OS === "ios" &&
    typeof pausable.pause === "function" &&
    typeof pausable.resume === "function";
  if (!isCurrentDeviceSpeechSession(session) || !isCurrentSpeech(mine)) return true;
  const source = { botId, messageId, callId };
  const control: VoiceControl = {
    pause: () => {
      if (!canPause) return;
      void pausable.pause?.();
      setPlayback(playbackState("paused", source, canPause), control);
    },
    resume: () => {
      if (!canPause) return;
      void pausable.resume?.();
      setPlayback(playbackState("playing", source, canPause), control);
    },
    stop: () => {
      deviceSpeechSession += 1;
      void Speech.stop();
      setPlayback(IDLE_PLAYBACK, null);
    },
  };
  setPlayback(playbackState("playing", source, canPause), control);
  let finished = false;
  try {
    const current = () => isCurrentDeviceSpeechSession(session) && isCurrentSpeech(mine);
    for (const utterance of utterances) {
      if (!current()) return true;
      await speakOneUtterance(
        Speech,
        utterance,
        voice,
        current,
        () => playback.status === "paused",
      );
    }
    finished = isCurrentDeviceSpeechSession(session) && isCurrentSpeech(mine);
    return true;
  } finally {
    releasePlayback(mine, isCurrentDeviceSpeechSession(session), finished);
  }
}

export async function speakUtterance(
  text: string,
  opts: SpeechOptions & { requestContext?: ApiRequestContext } = {},
): Promise<Uint8Array> {
  const requestContext = opts.requestContext ?? (await captureApiRequestContext());
  await ensureVoiceConsent(requestContext, opts.scope);
  return renderUtterance(text, opts, requestContext);
}

let consentRequest = 0;

/** Asks before audio or text reaches a voice recipient the user has not allowed yet; throws AiConsentBlocked on a refusal. */
export async function ensureVoiceConsent(
  requestContext: ApiRequestContext,
  scope?: SettingsScope,
  signal?: AbortSignal,
  prompt: boolean | "live" = true,
): Promise<void> {
  signal?.throwIfAborted();
  await ensureAiDataConsent({
    uses: ["voice"],
    status: () =>
      rpc(
        "aiConsent/status",
        {
          uses: ["voice"],
          ...(prompt === "live" ? { liveVoice: true } : {}),
          ...(scope ? { settingsScope: scope } : {}),
        },
        { requestContext, signal },
      ),
    prompt: (recipient) => {
      signal?.throwIfAborted();
      // Automatic meeting batches can expire in the background. Native alerts cannot be withdrawn.
      if (!prompt) return Promise.resolve(false);
      return withAbort(promptAiConsent(recipient), signal);
    },
    allow: (input) => {
      signal?.throwIfAborted();
      return allowPromptedAiConsent(
        scope ? { ...input, settingsScope: scope } : input,
        requestContext,
        signal,
      );
    },
    decline: (input) => {
      signal?.throwIfAborted();
      return rpc("aiConsent/decline", input, { requestContext, signal });
    },
    coalesceKey: signal
      ? JSON.stringify([aiConsentCoalesceKey(requestContext), ++consentRequest])
      : aiConsentCoalesceKey(requestContext),
  });
}

async function renderUtterance(
  text: string,
  opts: SpeechOptions,
  requestContext: ApiRequestContext,
  /** Stopping the speech it is for cancels the request. */
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const deadline = requestDeadline(VOICE_RESPONSE_TIMEOUT_MS, "Voice request timed out.", signal);
  try {
    const res = await withAbort(
      fetchServer(
        `${requestContext.apiBase}/api/voice/speak`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "rakazo://",
            ...requestContext.headers,
          },
          body: JSON.stringify({
            text,
            voiceId: opts.voiceId,
            botId: opts.botId,
            callId: opts.callId,
            scope: opts.scope,
          }),
          signal: deadline.signal,
        },
        requestContext.apiBase,
      ),
      deadline.signal,
      "Voice request aborted.",
    ).catch((error: unknown) => {
      throw deadline.signal.aborted ? error : new Error(errorText(error, t`Could not speak that.`));
    });
    if (!res.ok) {
      const body = await readVoiceError(res, deadline.signal);
      throw new Error(
        voiceAccountErrorText(body) ?? errorText(body.error ?? "", t`Could not speak that.`),
      );
    }
    return await readVoiceAudio(res, deadline.signal);
  } finally {
    deadline.dispose();
  }
}

// Hosted playback shares one HostedSession across a speakText call's utterances, so
// Pause/Resume/Stop keep working across the gap between them.

let hostedSpeechSession = 0;

function startHostedSpeechSession(): number {
  return ++hostedSpeechSession;
}

function isCurrentHostedSpeechSession(session: number): boolean {
  return session === hostedSpeechSession;
}

type HostedPlayerHandle = { pause(): void; resume(): void; stopNow(): void };

class HostedSession {
  private paused = false;
  private stopped = false;
  private player: HostedPlayerHandle | null = null;

  constructor(private readonly generation: number) {}

  get isStopped(): boolean {
    return this.stopped || !isCurrentHostedSpeechSession(this.generation);
  }

  get isPaused(): boolean {
    return this.paused;
  }

  setPlayer(player: HostedPlayerHandle | null): void {
    this.player = player;
    if (player && this.paused) player.pause();
  }

  pause(): void {
    this.paused = true;
    this.player?.pause();
  }

  resume(): void {
    this.paused = false;
    this.player?.resume();
  }

  stop(): void {
    this.stopped = true;
    this.player?.stopNow();
  }
}

/** Hosted voices send MP3; a server that renders speech itself (macOS) sends WAV. */
export function speechClipType(bytes: Uint8Array): { mimeType: string; extension: string } {
  const ascii = (start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end));
  return ascii(0, 4) === "RIFF" && ascii(8, 12) === "WAVE"
    ? { mimeType: "audio/wav", extension: "wav" }
    : { mimeType: "audio/mpeg", extension: "mp3" };
}

export async function playSpeechClip(bytes: Uint8Array, session?: HostedSession): Promise<void> {
  // Playback never waits on storage: a saved speed that loads late reaches the clip as it plays.
  void loadSpeechRate();
  const AudioCtor = (globalThis as { Audio?: typeof Audio }).Audio;
  if (typeof AudioCtor === "function") {
    await playWithHtmlAudio(AudioCtor, bytes, session);
    return;
  }
  await playWithNativeAudio(bytes, session);
}

async function playWithHtmlAudio(
  AudioCtor: typeof Audio,
  bytes: Uint8Array,
  session?: HostedSession,
): Promise<void> {
  if (session?.isStopped) return;
  const blob = new Blob([new Uint8Array(bytes)], { type: speechClipType(bytes).mimeType });
  const url = URL.createObjectURL(blob);
  let unsubscribe = () => {};
  try {
    const audio = new AudioCtor(url);
    const applyHtmlRate = () => {
      const rate = speechRate();
      audio.defaultPlaybackRate = rate;
      audio.playbackRate = rate;
    };
    applyHtmlRate();
    // A speed picked while the clip plays applies to it at once.
    unsubscribe = subscribeSpeechRate(applyHtmlRate);
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        audio.onended = null;
        audio.onerror = null;
        session?.setPlayer(null);
        if (error) reject(error);
        else resolve();
      };
      audio.onended = () => finish();
      audio.onerror = () => finish(new Error(t`Could not play that clip.`));
      session?.setPlayer({
        pause: () => audio.pause(),
        resume: () => void audio.play().catch(() => undefined),
        stopNow: () => {
          audio.pause();
          finish();
        },
      });
      if (session?.isStopped) {
        finish();
        return;
      }
      if (session?.isPaused) return;
      try {
        void audio
          .play()
          .catch((error: unknown) =>
            finish(error instanceof Error ? error : new Error(t`Could not play that clip.`)),
          );
      } catch (error) {
        finish(error instanceof Error ? error : new Error(t`Could not play that clip.`));
      }
    });
  } finally {
    unsubscribe();
    URL.revokeObjectURL(url);
  }
}

/**
 * How long a local clip may take to start. One that cannot (Android out of audio tracks) fails
 * by then, so a call moves on to listening instead of holding a silent line.
 */
const CLIP_START_MS = 3_000;

async function playWithNativeAudio(bytes: Uint8Array, session?: HostedSession): Promise<void> {
  if (session?.isStopped) return;
  await enterReadAloudAudio();
  const file = new File(
    Paths.cache,
    `rakazo-voice-${Date.now()}.${speechClipType(bytes).extension}`,
  );
  file.create({ overwrite: true });
  file.writeSync(bytesToBase64(bytes), { encoding: "base64" });
  const player = createAudioPlayer({ uri: file.uri }, { keepAudioSessionActive: onCall });
  // The playing clip's own watchdog, so a slower speed re-arms it before it can end the clip.
  let rearmPlaybackWatchdog: (() => void) | undefined;
  let unsubscribe: () => void = () => undefined;
  const applySpeechRate = () => {
    player.setPlaybackRate(speechRate(), "high");
    rearmPlaybackWatchdog?.();
  };
  try {
    applySpeechRate();
    // A speed picked while the clip plays applies to it at once.
    unsubscribe = subscribeSpeechRate(applySpeechRate);
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      // The clip length the playback watchdog is pacing, for a speed change mid-clip.
      let playedSeconds = 0;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        sub.remove();
        session?.setPlayer(null);
        if (error) reject(error);
        else resolve();
      };
      const armStartupWatchdog = () => {
        timer = setTimeout(() => finish(new Error(t`Could not play that clip.`)), CLIP_START_MS);
      };
      // A slower speed takes longer than the clip's own length to play. Until a moving
      // position shows the clip started, the startup deadline stays the one that applies.
      const armPlaybackWatchdog = () => {
        if (settled || session?.isPaused || playedSeconds <= 0) return;
        clearTimeout(timer);
        const rate = speechRate();
        timer = setTimeout(
          () => finish(new Error(t`Could not play that clip.`)),
          Math.min(120_000, Math.ceil((playedSeconds * 1000) / rate) + 8_000),
        );
      };
      rearmPlaybackWatchdog = armPlaybackWatchdog;
      const sub = player.addListener("playbackStatusUpdate", (status) => {
        if (status.error) {
          finish(new Error(status.error));
          return;
        }
        if (status.playbackState === "failed") {
          finish(new Error(t`Could not play that clip.`));
          return;
        }
        if (status.didJustFinish) {
          finish();
          return;
        }
        // Android reports playing while it is still buffering, so only a moving position shows
        // the clip has started.
        if (status.playing && status.currentTime > 0 && status.duration > 0 && !session?.isPaused) {
          playedSeconds = status.duration;
          armPlaybackWatchdog();
        }
      });
      session?.setPlayer({
        pause: () => {
          player.pause();
          // A long pause is not a stalled start. Leaving this timer armed
          // rejects the clip and drops Resume.
          clearTimeout(timer);
          timer = undefined;
        },
        resume: () => {
          player.play();
          if (!timer) armStartupWatchdog();
        },
        stopNow: () => {
          player.pause();
          finish();
        },
      });
      if (session?.isStopped) {
        finish();
        return;
      }
      if (session?.isPaused) return;
      armStartupWatchdog();
      try {
        player.play();
      } catch (error) {
        finish(error instanceof Error ? error : new Error(t`Could not play that clip.`));
      }
    });
  } finally {
    unsubscribe();
    player.release();
    try {
      file.delete();
    } catch {
      // already gone
    }
  }
}
