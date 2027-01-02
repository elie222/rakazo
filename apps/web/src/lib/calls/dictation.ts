import { t } from "@lingui/core/macro";
import { secureHttpOrigin } from "@rakazo/contracts/network-host";
import {
  combineTranscript,
  ENDPOINT_SILENCE_MS,
  isAbortError,
  normalizedTranscript,
  recognitionLocaleTag,
  speechLocaleTag,
  VOICE_RESPONSE_TIMEOUT_MS,
} from "@rakazo/core";
import { getActiveUiLocale } from "../locale/i18n.js";
import { desktopBridge } from "../platform/desktop.js";
import { selectedSpaceId } from "../query/rpc.js";
import { errorText } from "../query/user-error.js";
import { DesktopSpeechRecognition } from "./desktop-speech.js";
import { claimVoiceMicrophone } from "./meeting-microphone.js";
import { providerDictation } from "./provider-dictation-preference.js";
import { defaultLocalTranscriptionEngine, localTranscriptionModel } from "./tinyasr-preference.js";
import { TinyAsrSpeechRecognition } from "./tinyasr-speech.js";
import { ensureVoiceConsent } from "./voice-consent.js";

export type DictationMode = "hold" | "endpoint";

export type DictationSnapshot = {
  status: "idle" | "listening" | "transcribing";
  transcript: string;
  error?: string;
  permissionDenied?: boolean;
};

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult:
    | ((event: {
        resultIndex: number;
        results: ArrayLike<ArrayLike<{ transcript: string }>>;
      }) => void)
    | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

const IDLE: DictationSnapshot = { status: "idle", transcript: "" };
const ENDPOINT_TICK_MS = 80;
const SILENCE_RMS = 0.035;
export const MAX_ENDPOINT_RECORDING_MS = 30_000;
/** Web Speech codes that mean the cloud recognizer cannot be used. */
const WEB_SPEECH_SERVICE_ERRORS = new Set([
  "network",
  "service-not-allowed",
  "language-not-supported",
]);

export function systemSpeechAvailable(): boolean {
  if (typeof window === "undefined") return false;
  if (desktopBridge()?.speech) return Boolean(secureHttpOrigin(window.location?.href));
  if (electronSpeechHost()) return false;
  const host = window as Window & {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return Boolean(host.SpeechRecognition ?? host.webkitSpeechRecognition);
}

export function webSpeechAvailable(): boolean {
  return Boolean(speechRecognitionCtor());
}

/**
 * Electron exposes webkitSpeechRecognition without a speech-service key, so
 * recognition fails with `network`. Don't treat that API as available there.
 */
function electronSpeechHost(): boolean {
  if (typeof window !== "undefined") {
    const host = window as Window & { rakazoDesktop?: unknown };
    if (host.rakazoDesktop) return true;
  }
  if (typeof navigator === "undefined") return false;
  const agent = navigator.userAgent;
  return typeof agent === "string" && agent.includes("Electron");
}

/**
 * Phones cannot hold a speech session open: `start()` replays the system tone on every
 * restart and the session ends at each pause, so Web Speech there means one beep per
 * phrase and a transcript that keeps getting cut. Server transcription records silently,
 * so prefer it on mobile browsers wherever a provider can transcribe.
 */
export function prefersServerDictation(): boolean {
  if (typeof navigator === "undefined") return false;
  const agent = typeof navigator.userAgent === "string" ? navigator.userAgent : "";
  if (/android|iphone|ipod|ipad|mobile/i.test(agent)) return true;
  // iPadOS 13+ reports a desktop Safari user agent, so fall back to touch support.
  const touchPoints = typeof navigator.maxTouchPoints === "number" ? navigator.maxTouchPoints : 0;
  return touchPoints > 1 && /macintosh/i.test(agent);
}

export function usesTinyAsrDictation(): boolean {
  return (
    localTranscriptionModel.get() === defaultLocalTranscriptionEngine.id &&
    defaultLocalTranscriptionEngine.isSupported()
  );
}

export function usesServerDictation(transcribe: boolean | undefined): boolean {
  if (usesTinyAsrDictation()) return false;
  return (
    (prefersServerDictation() && transcribe !== false) ||
    Boolean(desktopBridge()?.speech && transcribe) ||
    (!webSpeechAvailable() && Boolean(transcribe))
  );
}

export function callInputAvailable(transcribe: boolean, automatic: boolean): boolean {
  if (!automatic && !usesServerDictation(transcribe)) return webSpeechAvailable();
  return (
    transcribe &&
    typeof navigator !== "undefined" &&
    typeof navigator.mediaDevices?.getUserMedia === "function" &&
    typeof MediaRecorder === "function" &&
    Boolean(audioContextCtor())
  );
}

/** Connected server transcription should take over after Web Speech cannot run. */
export function webSpeechNeedsServerFallback(
  error: string | undefined,
  transcribe: boolean,
): boolean {
  return transcribe && typeof error === "string" && WEB_SPEECH_SERVICE_ERRORS.has(error);
}

/**
 * Web Speech ends the session on its own, and every start() plays the recognizer's tone.
 * When the browser cannot hold the microphone the sessions end the moment they begin, so
 * an immediate restart turns into a stream of beeps. Back off, then hand the microphone
 * over instead of hammering it.
 */
const RESTART_SHORT_SESSION_MS = 400;
const RESTART_BACKOFF_AFTER = 2;
const RESTART_BACKOFF_MS = 900;
const RESTART_GIVE_UP_AFTER = 4;

/** English UI follows the browser; other UI languages keep matching regional variants. */
export function recognitionLanguage(): string {
  return recognitionLocaleTag(getActiveUiLocale(), navigator.language);
}

/**
 * Language hint for server transcription: the primary subtag of the app's own locale
 * (`es`, `pt`, `zh`). Undefined leaves detection to the provider, as when the app is in English
 * and the browser is not: either could be the language spoken.
 */
export function transcriptionLanguage(): string | undefined {
  const [language] = speechLocaleTag(getActiveUiLocale()).split("-");
  return recognitionLanguage().split("-")[0] === language ? language : undefined;
}

function speechRecognitionCtor(): SpeechRecognitionCtor | undefined {
  if (typeof window === "undefined") return undefined;
  if (usesTinyAsrDictation()) return TinyAsrSpeechRecognition;
  // The desktop app listens through the operating system's recognizer instead.
  if (desktopBridge()?.speech)
    return secureHttpOrigin(window.location?.href) ? DesktopSpeechRecognition : undefined;
  if (electronSpeechHost()) return undefined;
  const host = window as Window & {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return host.SpeechRecognition ?? host.webkitSpeechRecognition;
}

function audioContextCtor(): (new () => AudioContext) | undefined {
  if (typeof AudioContext === "function") return AudioContext;
  if (typeof window === "undefined") return undefined;
  const host = window as Window & { webkitAudioContext?: typeof AudioContext };
  return host.webkitAudioContext;
}

export class Dictation {
  private snapshot: DictationSnapshot = IDLE;
  private watchers = new Set<(s: DictationSnapshot) => void>();
  private recognition: SpeechRecognitionLike | null = null;
  private media: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private token = 0;
  private silenceTimer: ReturnType<typeof setTimeout> | undefined;
  private restartTimer: ReturnType<typeof setTimeout> | undefined;
  private requestCallId: string | undefined;
  private microphone?: AbortController;
  private transcribeAbort: AbortController | null = null;
  private audioContext: AudioContext | null = null;
  private vadTimer: ReturnType<typeof setInterval> | undefined;
  private speechSamples = 0;
  private sampleInput: (() => boolean) | undefined;
  /** Energy in this recording. A Web Speech prefix is not energy and must not start this true. */
  private heardSpeech = false;
  /** Silence may end an endpoint turn: prior text, or energy in this recording. */
  private endpointArmed = false;
  private onFinal: ((text: string) => void) | null = null;
  private deviceLanguage?: string;
  /** Mode of the running session: an endpoint turn reports back even without words. */
  private mode: DictationMode | null = null;

  subscribe(fn: (s: DictationSnapshot) => void): () => void {
    this.watchers.add(fn);
    fn(this.snapshot);
    return () => {
      this.watchers.delete(fn);
    };
  }

  get state(): DictationSnapshot {
    return this.snapshot;
  }

  get recording(): boolean {
    return this.media?.state === "recording";
  }

  /** A recorder still acquiring its track or capturing, not flushing its last audio. */
  get recordingOrStarting(): boolean {
    return this.recording || (!this.media && this.snapshot.status === "listening");
  }

  private set(next: DictationSnapshot) {
    if (next.status === "idle") {
      this.microphone?.abort();
      this.microphone = undefined;
    }
    this.snapshot = next;
    for (const watcher of [...this.watchers]) watcher(next);
  }

  stop(reason: "submit" | "cancel" | "replace" = "cancel") {
    this.endSession(reason, IDLE);
  }

  private endSession(reason: "submit" | "cancel" | "replace", next: DictationSnapshot) {
    this.token += 1;
    this.transcribeAbort?.abort();
    this.transcribeAbort = null;
    this.stopVad();
    clearTimeout(this.silenceTimer);
    this.silenceTimer = undefined;
    clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    const rec = this.recognition;
    this.recognition = null;
    if (rec) {
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
      try {
        if (reason === "submit") rec.stop();
        else rec.abort();
      } catch {
        // already stopped
      }
    }
    const media = this.media;
    this.media = null;
    if (media && media.state !== "inactive") {
      try {
        media.stop();
      } catch {
        // already stopped
      }
    }
    this.chunks = [];
    this.speechSamples = 0;
    this.heardSpeech = false;
    this.endpointArmed = false;
    this.onFinal = null;
    this.mode = null;
    if (this.snapshot.status !== "idle" || this.snapshot.error || next.error) this.set(next);
  }

  async listen(opts: {
    mode: DictationMode;
    callId?: string;
    /** The Space whose voice provider transcribes; unset takes the one selected now. */
    spaceId?: string | null;
    deviceLanguage?: string;
    transcribe?: boolean;
    autoLanguage?: boolean;
    endpointMs?: number;
    onFinal: (text: string) => void;
  }): Promise<void> {
    this.stop("replace");
    this.requestCallId = opts.callId;
    this.deviceLanguage = opts.deviceLanguage;
    const mine = this.token;
    const spaceId = opts.spaceId === undefined ? selectedSpaceId() : opts.spaceId;
    if (opts.autoLanguage && opts.transcribe === false) {
      this.set({
        ...IDLE,
        error: t`Connect a voice provider that transcribes, or turn off automatic language detection in Voice settings.`,
      });
      return;
    }
    this.onFinal = opts.onFinal;
    this.mode = opts.mode;
    this.set({ status: "listening", transcript: "" });
    // Calls already hold a lock for their entire session, including gaps between turns.
    if (this === dictation) {
      const microphone = new AbortController();
      this.microphone = microphone;
      try {
        const ready = claimVoiceMicrophone(microphone.signal);
        if (ready) await ready;
      } catch {
        this.failListening(mine, t`Microphone failed`);
        return;
      }
      if (mine !== this.token) return;
    }
    const transcribe = Boolean(opts.transcribe);
    // Desktop system speech is a fallback for an unconfigured transcription provider.
    // An unknown capability is not a refusal: a device whose browser cannot hold the
    // microphone open goes to the server even before the voice status has loaded.
    // The member's own choice covers hold-to-talk only: a call listens through the browser while
    // the bot speaks, which a recording cannot do. The on-device model wins over it, so speech
    // that was chosen to stay on the device is not sent to the provider.
    if (
      opts.autoLanguage ||
      usesServerDictation(opts.transcribe) ||
      (opts.mode === "hold" && transcribe && providerDictation.get() && !usesTinyAsrDictation())
    ) {
      await this.listenRecorder(
        mine,
        opts.mode,
        opts.endpointMs ?? ENDPOINT_SILENCE_MS,
        spaceId,
        opts.autoLanguage,
      );
      return;
    }
    if (webSpeechAvailable()) {
      this.listenWebSpeech(
        opts.mode,
        opts.endpointMs ?? ENDPOINT_SILENCE_MS,
        mine,
        transcribe,
        spaceId,
      );
      return;
    }
    this.set({
      ...IDLE,
      error: t`This browser has no on-device dictation. Connect a voice provider with transcription, or use Chrome / the desktop app.`,
    });
  }

  private listenWebSpeech(
    mode: DictationMode,
    endpointMs: number,
    mine: number,
    transcribe: boolean,
    spaceId: string | null,
  ) {
    const Ctor = speechRecognitionCtor();
    if (!Ctor) return;
    const rec = new Ctor();
    let live = true;
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = this.deviceLanguage ?? recognitionLanguage();
    // Chrome numbers results per session, so a restart starts over: keep the earlier text.
    let carried = "";
    let sessionStartedAt = Date.now();
    let shortSessions = 0;
    let sessionHeardSpeech = false;
    rec.onresult = (event) => {
      if (!live || this.token !== mine) return;
      // Each result index is a separate phrase. Matching text within this session
      // may be a real repetition; only deduplicate against a previous session.
      const session = normalizedTranscript(
        Array.from(event.results, (result) => result?.[0]?.transcript ?? "").join(" "),
      );
      if (session.trim()) {
        sessionHeardSpeech = true;
        shortSessions = 0;
      }
      const transcript = combineTranscript(carried, session);
      this.set({ status: "listening", transcript });
      if (mode !== "endpoint") return;
      // Every result means the caller was just heard, so the quiet gap is measured from
      // here. That includes Chrome finalising a phrase it already reported: its phrase
      // boundary is a breath, and the words repeat, so a window tied to new text alone
      // expires before Chrome opens its first interim for the rest of the sentence.
      if (!transcript) return;
      clearTimeout(this.silenceTimer);
      this.silenceTimer = setTimeout(() => {
        if (!live || this.token !== mine) return;
        this.finish(this.snapshot.transcript, mine);
      }, endpointMs);
    };
    rec.onerror = (event) => {
      if (!live || this.token !== mine) return;
      if (event.error === "aborted" || event.error === "no-speech") return;
      if (webSpeechNeedsServerFallback(event.error, transcribe)) {
        live = false;
        this.fallbackToServer(rec, mine, mode, endpointMs, spaceId);
        return;
      }
      live = false;
      const code = event.error;
      if (code === "not-allowed") {
        this.permissionDenied();
        return;
      }
      this.endSession("cancel", {
        ...IDLE,
        error: code ? t`Dictation failed: ${code}` : t`Dictation failed.`,
      });
    };
    rec.onend = () => {
      if (!live || this.token !== mine) return;
      if (this.snapshot.status === "idle") return;
      if (mode === "hold") {
        this.finish(this.snapshot.transcript, mine);
        return;
      }
      // Chrome ends the session on its own — after a pause, or its ~60s cap — and that
      // says nothing about whether the caller finished. Only the silence window above
      // ends an utterance; here we just pick the microphone back up — unless it keeps
      // ending straight away, which means the browser cannot hold the microphone at all.
      carried = this.snapshot.transcript;
      shortSessions =
        !sessionHeardSpeech && Date.now() - sessionStartedAt < RESTART_SHORT_SESSION_MS
          ? shortSessions + 1
          : 0;
      if (shortSessions >= RESTART_GIVE_UP_AFTER) {
        live = false;
        if (transcribe) {
          this.fallbackToServer(rec, mine, mode, endpointMs, spaceId);
          return;
        }
        this.releaseRecognition(rec);
        this.failListening(
          mine,
          t`The browser keeps dropping the microphone. Start dictation again to retry.`,
          true,
        );
        return;
      }
      const restart = () => {
        if (!live || this.token !== mine) return;
        try {
          sessionStartedAt = Date.now();
          sessionHeardSpeech = false;
          rec.start();
        } catch {
          this.set({ ...IDLE, error: t`Dictation ended unexpectedly.` });
        }
      };
      if (shortSessions >= RESTART_BACKOFF_AFTER) {
        this.restartTimer = setTimeout(restart, RESTART_BACKOFF_MS);
        return;
      }
      restart();
    };
    this.recognition = rec;
    try {
      sessionStartedAt = Date.now();
      rec.start();
    } catch {
      if (!live || this.token !== mine) return;
      if (transcribe) {
        live = false;
        this.fallbackToServer(rec, mine, mode, endpointMs, spaceId);
        return;
      }
      live = false;
      this.releaseRecognition(rec);
      this.set({ ...IDLE, error: t`Dictation failed.` });
    }
  }

  private fallbackToServer(
    rec: SpeechRecognitionLike,
    mine: number,
    mode: DictationMode,
    endpointMs: number,
    spaceId: string | null,
  ) {
    const recognized = normalizedTranscript(this.snapshot.transcript);
    this.releaseRecognition(rec);
    clearTimeout(this.silenceTimer);
    this.silenceTimer = undefined;
    if (this.token !== mine) return;
    this.set({ status: "listening", transcript: recognized });
    void this.listenRecorder(mine, mode, endpointMs, spaceId);
  }

  private releaseRecognition(rec: SpeechRecognitionLike) {
    rec.onresult = null;
    rec.onerror = null;
    rec.onend = null;
    if (this.recognition === rec) this.recognition = null;
    try {
      rec.abort();
    } catch {
      // already stopped
    }
  }

  private permissionDenied() {
    const prefix = normalizedTranscript(this.snapshot.transcript);
    const hold = this.mode === "hold";
    const onFinal = this.onFinal;
    this.endSession("cancel", {
      ...IDLE,
      transcript: hold ? prefix : "",
      permissionDenied: true,
      error: desktopBridge()?.speech
        ? t`Allow Rakazo to use Speech Recognition and the microphone in System Settings.`
        : t`Allow microphone access in your device or browser settings.`,
    });
    if (!hold && prefix) onFinal?.(prefix);
  }

  private async listenRecorder(
    mine: number,
    mode: DictationMode,
    endpointMs: number,
    spaceId: string | null,
    autoLanguage = false,
  ) {
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
      });
    } catch (error) {
      if (this.token !== mine) return;
      if (error instanceof Error && error.name === "NotAllowedError")
        return this.permissionDenied();
      this.failListening(mine, errorText(error, t`Microphone failed`));
      return;
    }
    if (this.token !== mine) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    // Prior text may end the turn on a quiet gap. It is not energy in this recording:
    // a silent fallback must not be uploaded on top of the Web Speech prefix.
    const keptSpeech = this.snapshot.transcript.trim().length > 0;
    this.speechSamples = 0;
    this.heardSpeech = false;
    this.endpointArmed = keptSpeech;
    const endpoint = mode === "endpoint";
    const monitoring = this.monitorInput(stream, mine, endpoint ? endpointMs : undefined);
    if (endpoint && !monitoring) {
      for (const track of stream.getTracks()) track.stop();
      this.failListening(
        mine,
        t`This browser can't detect when you stop talking. Use Chrome, the desktop app, or hold-to-talk in the composer.`,
      );
      return;
    }
    let media: MediaRecorder | undefined;
    try {
      media = new MediaRecorder(stream);
      this.media = media;
      this.chunks = [];
      media.ondataavailable = (event) => {
        if (this.token !== mine) return;
        if (event.data.size) this.chunks.push(event.data);
      };
      media.onstop = () => {
        if (this.token === mine) this.sampleInput?.();
        for (const track of stream.getTracks()) track.stop();
        if (this.token !== mine) return;
        this.microphone?.abort();
        this.microphone = undefined;
        this.stopVad();
        void this.transcribeChunks(mine, spaceId, autoLanguage);
      };
      media.start(mode === "endpoint" ? 250 : undefined);
      this.set({ ...this.snapshot });
    } catch (error) {
      if (media) {
        media.ondataavailable = null;
        media.onstop = null;
      }
      for (const track of stream.getTracks()) track.stop();
      if (this.media === media) this.media = null;
      if (this.token !== mine) return;
      this.stopVad();
      this.failListening(mine, errorText(error, t`Dictation failed.`));
    }
  }

  /**
   * Watches the microphone level so a recording that never rose above the speech
   * threshold is not sent to a transcription model, which invents text for silence.
   * Endpoint mode also uses it to end the turn after a quiet gap; `endpointMs` is
   * undefined in hold mode, where the caller's release ends the turn.
   */
  private monitorInput(stream: MediaStream, mine: number, endpointMs: number | undefined): boolean {
    const Ctor = audioContextCtor();
    if (!Ctor) return false;
    try {
      const ctx = new Ctor();
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 2048;
      source.connect(analyser);
      this.audioContext = ctx;
      if (ctx.state === "suspended") void ctx.resume().catch(() => undefined);
      const data = new Uint8Array(analyser.fftSize);
      this.sampleInput = () => {
        if (this.token !== mine || ctx.state !== "running") return false;
        analyser.getByteTimeDomainData(data);
        let sum = 0;
        for (const sample of data) {
          const n = (sample - 128) / 128;
          sum += n * n;
        }
        this.speechSamples += 1;
        const speech = Math.sqrt(sum / data.length) > SILENCE_RMS;
        if (speech) {
          this.heardSpeech = true;
          this.endpointArmed = true;
        }
        return speech;
      };
      let silentFor = 0;
      const startedAt = Date.now();
      this.vadTimer = setInterval(() => {
        const media = this.media;
        if (this.token !== mine || !media || media.state === "inactive") return;
        const speaking = this.sampleInput?.();
        const full =
          endpointMs !== undefined && Date.now() - startedAt >= MAX_ENDPOINT_RECORDING_MS;
        if (full && !this.endpointArmed) {
          this.finish(this.snapshot.transcript, mine);
          return;
        }
        if (!full) {
          if (speaking) {
            silentFor = 0;
            return;
          }
          if (endpointMs === undefined || !this.endpointArmed) return;
          silentFor += ENDPOINT_TICK_MS;
          if (silentFor < endpointMs) return;
        }
        this.stopVad();
        try {
          media.stop();
        } catch {
          // already stopped
        }
      }, ENDPOINT_TICK_MS);
      return true;
    } catch {
      this.stopVad();
      return false;
    }
  }

  private stopVad() {
    clearInterval(this.vadTimer);
    this.vadTimer = undefined;
    this.sampleInput = undefined;
    const ctx = this.audioContext;
    this.audioContext = null;
    if (ctx) void ctx.close().catch(() => undefined);
  }

  private async transcribeChunks(mine: number, spaceId: string | null, autoLanguage: boolean) {
    const requestCallId = this.requestCallId;
    if (this.token !== mine) return;
    // Whisper-style models invent text for silence, so a recording that never rose above
    // the speech threshold is not sent. Require multiple running-context readings so
    // a quick release with only a final sample still gets transcribed.
    if (this.speechSamples >= 2 && !this.heardSpeech) {
      this.chunks = [];
      this.media = null;
      // `heardSpeech` is energy in this recording only. Deliver a Web Speech prefix
      // without asking a model to invent text for the silent fallback.
      const prefix = normalizedTranscript(this.snapshot.transcript);
      if (prefix) {
        this.finish(prefix, mine);
        return;
      }
      this.set({ ...IDLE, error: t`Didn't catch that.` });
      return;
    }
    const blob = new Blob(this.chunks, { type: this.chunks[0]?.type || "audio/webm" });
    this.chunks = [];
    if (!blob.size) {
      this.finish(normalizedTranscript(this.snapshot.transcript), mine);
      return;
    }
    this.set({ status: "transcribing", transcript: this.snapshot.transcript });
    const abort = new AbortController();
    this.transcribeAbort = abort;
    const timedOutMessage = t`Transcription request timed out.`;
    const couldNotTranscribe = t`Could not transcribe that recording.`;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await ensureVoiceConsent(spaceId, undefined, abort.signal);
      if (this.token !== mine) return;
      timer = setTimeout(() => abort.abort(new Error(timedOutMessage)), VOICE_RESPONSE_TIMEOUT_MS);
      const [buffer, { transcribeAudio }] = await Promise.all([
        blob.arrayBuffer(),
        import("./transcribe-audio.js"),
      ]);
      if (this.token !== mine) return;
      const text = await transcribeAudio(new Uint8Array(buffer), {
        spaceId,
        mimeType: blob.type,
        language: autoLanguage
          ? undefined
          : (this.deviceLanguage?.split("-")[0]?.toLowerCase() ?? transcriptionLanguage()),
        callId: requestCallId,
        signal: abort.signal,
      });
      if (this.token !== mine) return;
      // The recorder captures fresh audio, so matching words are intentional repetitions.
      const prefix = normalizedTranscript(this.snapshot.transcript);
      this.finish(
        prefix ? [prefix, normalizedTranscript(text)].filter(Boolean).join(" ") : text,
        mine,
      );
    } catch (error) {
      // User cancel bumps token in stop() before aborting, so a matching token
      // means the deadline timer fired. Browsers may reject fetch as AbortError
      // instead of signal.reason; surface the timeout either way.
      if (this.token !== mine) return;
      if (abort.signal.aborted || isAbortError(error)) {
        this.failListening(mine, timedOutMessage);
        return;
      }
      this.failListening(mine, errorText(error, couldNotTranscribe));
    } finally {
      clearTimeout(timer);
      if (this.transcribeAbort === abort) this.transcribeAbort = null;
    }
  }

  submitHold() {
    if (this.media && this.media.state !== "inactive") {
      this.set({ status: "transcribing", transcript: this.snapshot.transcript });
      this.media.stop();
      return;
    }
    if (this.recognition instanceof TinyAsrSpeechRecognition) {
      this.set({ status: "transcribing", transcript: this.snapshot.transcript });
      this.recognition.stop();
      return;
    }
    this.finish(this.snapshot.transcript, this.token);
  }

  private failListening(mine: number, message: string, showError = false) {
    if (this.token !== mine) return;
    const prefix = normalizedTranscript(this.snapshot.transcript);
    if (prefix) {
      this.finish(prefix, mine, showError ? message : undefined);
      return;
    }
    this.set({ ...IDLE, error: message });
  }

  private finish(text: string, mine: number, error?: string) {
    if (this.token !== mine) return;
    const trimmed = text.trim();
    const onFinal = this.onFinal;
    const mode = this.mode;
    this.stop("submit");
    if (error) this.set({ ...IDLE, error });
    if (trimmed) onFinal?.(trimmed);
    // An endpoint session ends with the attempt, words or not. Report the empty turn
    // too, so a caller holding the microphone open starts the next attempt; hold mode
    // watches for idle itself.
    else if (mode === "endpoint") onFinal?.("");
  }
}

export const dictation = new Dictation();
// Starting or ending a call must not abort a submitted recording from another chat.
export const callDictation = new Dictation();
