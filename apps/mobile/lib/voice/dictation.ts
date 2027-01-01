/**
 * On-device dictation for calls and the composer, mirroring the web store's endpoint mode: the recognizer
 * reports words, and only a quiet gap measured here ends a turn. The recognizer's own
 * `isFinal` / `end` is a breath or an OS timeout, never the caller finishing a sentence.
 * Its end of speech together with its final words is stronger, so that shortens the gap.
 */

import {
  combineTranscript,
  joinTranscript,
  normalizedTranscript,
  supportedSpeechTag,
} from "@rakazo/core";
import { Platform } from "react-native";
import { reportMobileError } from "../platform/monitoring";
import {
  getAppleSpeechRecognizer,
  isAppleSpeechAnalyzerAvailable,
} from "./apple-speech-recognizer";
import { isTinyAsrNativeAvailable } from "./tinyasr-models";
import { loadTinyAsrEnabled } from "./tinyasr-preference";
import { getTinyAsrRecognizer } from "./tinyasr-recognizer";

/** Quiet gap that ends an utterance. A natural breath is well under it, a finished turn well over. */
export const ENDPOINT_SILENCE_MS = 1_200;
/**
 * Quiet gap once the recognizer has reported the end of speech and finalised the words. It
 * reports that only after a pause of its own, so the caller has been quiet for longer than
 * this. Android reports both; iOS never reports the end of speech and keeps the full gap.
 */
export const END_OF_SPEECH_GRACE_MS = 500;
const RESTART_MIN_MS = 250;
const LEVEL_INTERVAL_MS = 100;
const RESTART_MAX_MS = 2_000;
/** Restarts in a row that hear nothing: the recognizer is wedged, stop churning the mic. */
const MAX_DEAD_RESTARTS = 5;
export const QUIET_RESTART_MS = 15_000;
/** Errors that mean this turn cannot recover; the rest are routine and `end` restarts. */
const FATAL_ERRORS = new Set([
  "not-allowed",
  "service-not-allowed",
  "audio-capture",
  "language-not-supported",
  "bad-grammar",
]);
/** Recoverable errors that indicate failure if the last empty attempt still has one. */
const TRANSIENT_ERRORS = new Set(["client", "busy", "network", "unknown", "too-many-requests"]);

export type DictationGiveUp = "idle" | "failed";

type ResultEvent = { isFinal: boolean; results: { transcript: string }[] };
type ErrorEvent = { error?: string };
type DictationEventMap = {
  result: ResultEvent;
  end: null;
  error: ErrorEvent;
  speechstart: null;
  speechend: null;
  volumechange: { value: number };
};
type AudioSession = { category: string; categoryOptions: string[]; mode: string };

/** The slice of `expo-speech-recognition` this module needs, so tests can drive the events. */
export type SpeechRecognizer = {
  start(options: {
    lang: string;
    interimResults: boolean;
    continuous: boolean;
    iosCategory?: AudioSession;
    volumeChangeEventOptions?: { enabled: boolean; intervalMillis: number };
  }): void;
  getAudioSessionCategoryAndOptionsIOS(): AudioSession;
  stop(): void;
  abort(): void;
  isRecognitionAvailable(): boolean;
  requestPermissionsAsync(): Promise<{ granted: boolean }>;
  getSupportedLocales(options: Record<string, never>): Promise<{ locales: string[] }>;
  addListener<Event extends keyof DictationEventMap>(
    event: Event,
    listener: (payload: DictationEventMap[Event]) => void,
  ): { remove: () => void };
};

type Session = {
  recognizer: SpeechRecognizer;
  lang: string;
  call: boolean;
  onInterim?: (text: string) => void;
  onFinal: (text: string) => void;
  onGiveUp?: (reason: DictationGiveUp) => void;
  onLevel?: (level: number) => void;
  /** Quiet gap that ends the utterance. */
  endpointMs: number;
  /** The caller chose the gap, so the silence timer alone ends a quiet session. */
  ownEndpoint: boolean;
  /** The words last reported, so a repeated result is not mistaken for new speech. */
  reported: string;
  subs: { remove: () => void }[];
  /** Text from earlier recognizer sessions, plus phrases the running one has finalised. */
  carried: string;
  /**
   * The running session's first final settled where its replay of the carried text ends,
   * so later phrases are new words and are appended as they are.
   */
  replayMerged: boolean;
  /** Live words of the running recognizer session. */
  heard: string;
  /** The recognizer reported the end of speech, and has not heard the caller start again. */
  speechEnded: boolean;
  /** The recognizer finalised its words, and has not heard new ones since. */
  finalized: boolean;
  silence?: ReturnType<typeof setTimeout>;
  /** The shorter gap that runs once the recognizer reports both of the above. */
  grace?: ReturnType<typeof setTimeout>;
  restart?: ReturnType<typeof setTimeout>;
  quiet?: ReturnType<typeof setTimeout>;
  backoff: number;
  deadRestarts: number;
  /** Reset on each native start: only the last attempt classifies empty exhaustion. */
  transientError: boolean;
};

let injected: SpeechRecognizer | null = null;
/** Test seam: an injected recognizer replaces the native module. */
export function setSpeechRecognizer(recognizer: SpeechRecognizer | null): void {
  injected = recognizer;
  supported = null;
}

async function load(lang?: string): Promise<SpeechRecognizer> {
  if (injected) return injected;
  if (isTinyAsrNativeAvailable() && (await loadTinyAsrEnabled())) {
    return getTinyAsrRecognizer();
  }
  if (Platform.OS === "ios" && lang && (await isAppleSpeechAnalyzerAvailable(lang))) {
    return getAppleSpeechRecognizer();
  }
  // The native recognizer loads on first dictation, not with every screen that imports this.
  const { ExpoSpeechRecognitionModule } = await import("expo-speech-recognition");
  return ExpoSpeechRecognitionModule as unknown as SpeechRecognizer;
}

let supported: Promise<string[]> | null = null;

/**
 * iOS starts a recognizer only for a tag it lists exactly. Android takes any regional tag, and
 * asking it would start its recognition service first, so it lists nothing here.
 */
function supportedLocales(recognizer: SpeechRecognizer): Promise<string[]> {
  if (Platform.OS !== "ios") return Promise.resolve([]);
  if (supported) return supported;
  const pending = recognizer.getSupportedLocales({}).then(
    (result) => result.locales,
    () => {
      if (supported === pending) supported = null;
      return [];
    },
  );
  supported = pending;
  return pending;
}

/** A session older than this one can never deliver a final. */
let token = 0;
let active: Session | null = null;

/** True when the device can recognise speech itself and the caller allowed it. */
export async function available(): Promise<boolean> {
  try {
    const recognizer = await load();
    if (!recognizer.isRecognitionAvailable()) return false;
    return (await recognizer.requestPermissionsAsync()).granted;
  } catch {
    return false;
  }
}

export function stop(): void {
  const session = active;
  active = null;
  token += 1;
  if (!session) return;
  clearTimeout(session.silence);
  clearTimeout(session.grace);
  clearTimeout(session.restart);
  clearTimeout(session.quiet);
  for (const sub of session.subs) sub.remove();
  try {
    session.recognizer.abort();
  } catch {
    // already stopped
  }
}

/** Ends the running session now and delivers what it heard. */
export function finishListening(): void {
  if (active) finish(active, "idle");
}

/**
 * Opens the microphone until a quiet gap ends the utterance, or `signal` aborts it.
 * A caller's own `endpointMs` also counts from the start, so a mic that never hears
 * anything closes too.
 */
export async function listen(opts: {
  onInterim?: (text: string) => void;
  onFinal: (text: string) => void;
  onGiveUp?: (reason: DictationGiveUp) => void;
  /** The microphone's loudness from 0 (silence) to 1, a few times a second. */
  onLevel?: (level: number) => void;
  signal?: AbortSignal;
  lang?: string;
  endpointMs?: number;
  call?: boolean;
}): Promise<void> {
  // A cancelled request can arrive after a newer session started; it must not stop that one.
  if (opts.signal?.aborted) return;
  stop();
  const mine = token;
  const recognizer = await load(opts.lang || "en-US");
  const lang = supportedSpeechTag(opts.lang || "en-US", await supportedLocales(recognizer));
  // A hang-up or a newer session landed while the native module was loading.
  if (token !== mine) return;
  // A signal aborted during loading never fires the listener added below, so check it here.
  if (opts.signal?.aborted) return;
  const session: Session = {
    recognizer,
    lang,
    call: opts.call ?? false,
    onInterim: opts.onInterim,
    onFinal: opts.onFinal,
    onGiveUp: opts.onGiveUp,
    onLevel: opts.onLevel,
    endpointMs: opts.endpointMs ?? ENDPOINT_SILENCE_MS,
    ownEndpoint: opts.endpointMs !== undefined,
    reported: "",
    subs: [],
    carried: "",
    replayMerged: false,
    heard: "",
    speechEnded: false,
    finalized: false,
    backoff: RESTART_MIN_MS,
    deadRestarts: 0,
    transientError: false,
  };
  active = session;
  session.subs = [
    recognizer.addListener("result", (event) => onResult(session, event)),
    recognizer.addListener("end", () => onEnd(session)),
    recognizer.addListener("error", (event) => onError(session, event)),
    recognizer.addListener("speechstart", () => {
      if (active === session) cancelGrace(session);
    }),
    recognizer.addListener("speechend", () => {
      if (active !== session) return;
      session.speechEnded = true;
      armGrace(session);
    }),
  ];
  if (opts.signal) {
    const signal = opts.signal;
    const onAbort = () => {
      if (active === session) stop();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    session.subs.push({ remove: () => signal.removeEventListener("abort", onAbort) });
  }
  if (opts.onLevel) {
    // The recognizer reports -2 to 10, where anything under 0 is inaudible.
    session.subs.push(
      recognizer.addListener("volumechange", (event) => {
        if (active === session) session.onLevel?.(Math.min(1, Math.max(0, event.value / 10)));
      }),
    );
  }
  try {
    start(session);
  } catch {
    giveUp(session, "failed", "start-failed");
    return;
  }
  if (session.ownEndpoint) armSilence(session);
}

/** Ends the utterance once nothing new is heard for the session's quiet gap. */
function armSilence(session: Session): void {
  clearTimeout(session.silence);
  session.silence = setTimeout(() => finish(session, "idle"), session.endpointMs);
}

/**
 * Ends the turn after the shorter gap once the recognizer has reported both the end of speech
 * and its final words. The full gap keeps running underneath, so cancelling this falls back
 * to it. A caller's own pause limit is never shortened.
 */
function armGrace(session: Session): void {
  if (session.ownEndpoint || !session.speechEnded || !session.finalized) return;
  if (!transcript(session)) return;
  clearTimeout(session.grace);
  session.grace = setTimeout(() => finish(session, "idle"), END_OF_SPEECH_GRACE_MS);
}

/** The caller may still be talking, so only the full gap can end the turn. */
function cancelGrace(session: Session): void {
  session.speechEnded = false;
  session.finalized = false;
  clearTimeout(session.grace);
}

function start(session: Session): void {
  if (active !== session) return;
  session.transientError = false;
  session.recognizer.start({
    lang: session.lang,
    interimResults: true,
    continuous: true,
    ...(session.onLevel
      ? { volumeChangeEventOptions: { enabled: true, intervalMillis: LEVEL_INTERVAL_MS } }
      : {}),
    ...(session.call
      ? { iosCategory: session.recognizer.getAudioSessionCategoryAndOptionsIOS() }
      : {}),
  });
  watchQuiet(session);
}

function watchQuiet(session: Session): void {
  clearTimeout(session.quiet);
  session.quiet = setTimeout(() => {
    if (active !== session) return;
    try {
      session.recognizer.abort();
    } catch {
      giveUp(session, "failed", "start-failed");
    }
  }, QUIET_RESTART_MS);
}

function onResult(session: Session, event: ResultEvent): void {
  if (active !== session) return;
  // Collapsed spacing, so a final that only respaces the live words is not new speech.
  const heard = normalizedTranscript(event.results?.[0]?.transcript ?? "");
  session.backoff = RESTART_MIN_MS;
  session.deadRestarts = 0;
  if (heard.trim()) watchQuiet(session);
  // Android reports a phrase once and starts over, iOS grows one transcript: folding a
  // final into the carried text and clearing the live one covers both.
  // Words after a final open a new phrase: the caller kept talking. Words between the end
  // of speech and the final are the recognizer catching up on the same phrase.
  if (heard.trim() && session.finalized) cancelGrace(session);
  if (event.isFinal) {
    session.carried = transcript(session, heard);
    // A final closes the phrase the session was hearing, even when it reports no words.
    if (heard.trim() || session.heard.trim()) session.replayMerged = true;
    session.heard = "";
    session.finalized = true;
  } else {
    session.heard = heard;
  }
  const text = transcript(session);
  if (!text && !session.ownEndpoint) return;
  // With the caller's own pause limit, only new words count as being heard.
  if (session.ownEndpoint && text === session.reported) return;
  session.reported = text;
  session.onInterim?.(text);
  // Clear withdrawn words from the composer without counting silence as new speech.
  if (!text) return;
  // Any result means the caller was just heard, so the quiet gap restarts here — including
  // a phrase the recognizer finalises after repeating it, whose boundary is a breath.
  armSilence(session);
  armGrace(session);
}

function onEnd(session: Session): void {
  if (active !== session) return;
  clearTimeout(session.quiet);
  // Until the restart the recognizer cannot hear the caller start again.
  cancelGrace(session);
  // iOS ends a session on its own — on a pause, an interruption, or its own cap — and that
  // says nothing about whether the caller finished. Pick the microphone straight back up.
  session.carried = transcript(session);
  session.replayMerged = false;
  session.heard = "";
  session.deadRestarts += 1;
  if (session.deadRestarts > MAX_DEAD_RESTARTS) {
    const failed = session.transientError && !session.carried;
    // A recognizer that keeps failing gives up; one that just ended quietly during a pause
    // keeps restarting when the caller's own silence timer decides when the pause is over.
    if (failed || !session.ownEndpoint) {
      giveUp(session, failed ? "failed" : "idle", failed ? "transient-restarts" : "empty-restarts");
      return;
    }
  }
  clearTimeout(session.restart);
  const delay = session.backoff;
  session.backoff = Math.min(RESTART_MAX_MS, session.backoff * 2);
  session.restart = setTimeout(() => {
    if (active !== session) return;
    try {
      start(session);
    } catch {
      giveUp(session, "failed", "start-failed");
    }
  }, delay);
}

function onError(session: Session, event: ErrorEvent): void {
  if (active !== session) return;
  if (!event?.error) return;
  if (TRANSIENT_ERRORS.has(event.error)) session.transientError = true;
  if (FATAL_ERRORS.has(event.error)) giveUp(session, "failed", event.error);
}

function giveUp(session: Session, reason: DictationGiveUp, code: string): void {
  if (active !== session) return;
  if (reason === "failed") {
    reportMobileError(new Error(`Speech recognition stopped: ${code}`), "voice.microphone", {
      source: "dictation",
    });
  }
  finish(session, reason);
}

function finish(session: Session, reason?: DictationGiveUp): void {
  if (active !== session) return;
  const text = transcript(session);
  const { onFinal } = session;
  stop();
  if (text) onFinal(text);
  else if (reason) session.onGiveUp?.(reason);
}

/**
 * A restarted recognizer may replay words it already reported, so only its first phrase is
 * merged at the overlap. After that a repeated word is the caller repeating it.
 */
function transcript(session: Session, heard = session.heard): string {
  return session.replayMerged
    ? joinTranscript(session.carried, heard)
    : combineTranscript(session.carried, heard);
}
