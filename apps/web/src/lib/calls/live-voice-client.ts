import { t } from "@lingui/core/macro";
import type { LiveScreenTarget, ScreenApproval } from "@rakazo/contracts/voice-live";
import { buildLiveVoiceWsUrl, VOICE_LIVE_SAMPLE_RATE } from "@rakazo/contracts/voice-live";
import type { LiveVoiceLinkMessage } from "@rakazo/core";
import { bytesToBase64, LiveVoiceLink, voiceTiming } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { analyticsSurface } from "../platform/desktop.js";
import { createSpaceRpc } from "../query/rpc.js";
import { liveUtterance } from "./live-utterance.js";
import { speechRate } from "./speech-rate-preference.js";

const FAREWELL_DRAIN_MS = 4_000;
const AUDIO_RESUME_TIMEOUT_MS = 500;
/** Head start of speech after silence, so a chunk that arrives late leaves no gap. */
const PLAYBACK_LEAD_S = 0.08;
/** Audio waiting to play beyond this came faster than real time, so its speed can change. */
const SPEED_BACKLOG_S = 0.25;
/** A connection that is back sooner than this needs no sound about it. */
const AWAY_CUE_MS = 1_000;
const CUE_GAIN = 0.08;
const CUE_NOTE_S = 0.12;
/** Falling when the connection is lost, rising when it is back. */
const AWAY_NOTES_HZ = [425, 320];
const BACK_NOTES_HZ = [320, 425];

export interface LiveVoiceClient {
  decide?(id: string, allow: boolean): void;
  setMuted(muted: boolean): void;
  sendText(text: string): void;
  close(): void;
}

interface LiveVoiceSessionHost {
  screen?: LiveScreenTarget;
  transcribe?: (pcm: Uint8Array) => Promise<string | null>;
  onTextAccepted?: (text: string) => void;
  onApproval?: (action?: ScreenApproval) => void;
  onApp?: (name: string) => void;
  onHighlight?: (label: string, window?: string) => void;
  botId?: string;
  callId: string;
  /** The bot placed the call and speaks first, so the microphone waits for the connection. */
  botSpeaksFirst?: boolean;
  spaceId?: string | null;
  language?: string;
  isActive: () => boolean;
  isMuted: () => boolean;
  onUpdate: (patch: {
    phase?: "listening" | "thinking" | "speaking";
    connectedAt?: number;
    caption?: string;
    heard?: string;
    muted?: boolean;
    microphoneError?: string;
    microphoneReady?: boolean;
    /** The connection is lost and the call is being taken back. */
    reconnecting?: boolean;
    /** Where the call ends because its credits allow no more; undefined clears it. */
    endsAt?: string;
    exchange?: { role: "user" | "bot"; text: string };
  }) => void;
  /** Live voice did not start; `reason` is the server's explanation, when it gave one. */
  onFallback: (reason?: string) => void;
  /** The call is over; `error` says why when it broke off. */
  onEnd: (error?: string) => void;
}

/** Wires a live voice client into the shared call session state store. */
export function startLiveVoiceSession(host: LiveVoiceSessionHost): LiveVoiceClient {
  return openLiveVoiceClient({
    screen: host.screen,
    transcribe: host.transcribe,
    onTextAccepted: host.onTextAccepted,
    onApproval: host.onApproval,
    onApp: host.onApp,
    onHighlight: host.onHighlight,
    botId: host.botId,
    callId: host.callId,
    botSpeaksFirst: host.botSpeaksFirst,
    spaceId: host.spaceId,
    language: host.language,
    isMuted: host.isMuted,
    onReady: () => {
      if (host.isActive()) {
        host.onUpdate({ phase: "listening", connectedAt: Date.now(), caption: "" });
      }
    },
    onPhase: (phase) => {
      if (host.isActive()) host.onUpdate({ phase });
    },
    onCaption: (role, text) => {
      if (host.isActive())
        host.onUpdate(role === "user" ? { heard: text, caption: "" } : { caption: text });
    },
    onTranscript: (role, text) => {
      const trimmed = text.trim();
      if (!host.isActive() || !trimmed) return;
      host.onUpdate({
        ...(role === "bot" ? { caption: trimmed } : { heard: trimmed }),
        exchange: { role, text: trimmed },
      });
    },
    onMicReady: () => {
      if (host.isActive()) host.onUpdate({ microphoneReady: true });
    },
    onReconnecting: (reconnecting) => {
      if (host.isActive()) host.onUpdate({ reconnecting });
    },
    onTimeLimit: (endsAt) => {
      if (host.isActive()) host.onUpdate({ endsAt });
    },
    onMicError: (microphoneError) => {
      if (host.isActive()) host.onUpdate({ microphoneError, muted: true });
    },
    onClosed: (reason) => {
      if (!host.isActive()) return;
      if (reason?.beforeReady && !host.screen) {
        host.onFallback(reason.refusal);
        return;
      }
      if (reason?.error) host.onUpdate({ caption: reason.error });
      host.onEnd(reason?.error);
    },
  });
}

interface LiveVoiceClientOptions {
  screen?: LiveScreenTarget;
  transcribe?: (pcm: Uint8Array) => Promise<string | null>;
  onTextAccepted?: (text: string) => void;
  onApproval?: (action?: ScreenApproval) => void;
  onApp?: (name: string) => void;
  onHighlight?: (label: string, window?: string) => void;
  botId?: string;
  callId: string;
  botSpeaksFirst?: boolean;
  spaceId?: string | null;
  language?: string;
  isMuted: () => boolean;
  onReady: () => void;
  onPhase: (phase: "listening" | "thinking" | "speaking") => void;
  onCaption?: (speaker: "user" | "bot", text: string) => void;
  onTranscript: (speaker: "user" | "bot", text: string) => void;
  onReconnecting: (reconnecting: boolean) => void;
  onTimeLimit?: (endsAt: string | undefined) => void;
  onClosed: (reason?: {
    error?: string;
    refusal?: string;
    farewell?: string;
    beforeReady: boolean;
  }) => void;
  onMicReady: () => void;
  onMicError: (message: string) => void;
}

function base64ToInt16(base64: string): Int16Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 2));
}

/** Downsamples or resamples Float32 mono audio to 24 kHz 16-bit signed little-endian PCM. */
export function float32ToPcm16AtTargetRate(
  input: Float32Array,
  sourceRate: number,
  targetRate: number,
): Uint8Array {
  const outputLength =
    sourceRate === targetRate
      ? input.length
      : Math.max(1, Math.round((input.length * targetRate) / sourceRate));
  const out = new Uint8Array(outputLength * 2);
  const view = new DataView(out.buffer);
  const ratio = sourceRate / targetRate;
  for (let i = 0; i < outputLength; i++) {
    const sample =
      sourceRate === targetRate
        ? input[i]!
        : input[Math.min(input.length - 1, Math.floor(i * ratio))]!;
    const clamped = Math.max(-1, Math.min(1, sample));
    view.setInt16(
      i * 2,
      clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff),
      true,
    );
  }
  return out;
}

/**
 * Bidirectional 24 kHz PCM16 Web Audio + WebSocket client for in-app live voice calls.
 * Handles continuous mic capture, jitter-free playback scheduling, and instant barge-in flush.
 */
function openLiveVoiceClient(options: LiveVoiceClientOptions): LiveVoiceClient {
  const timing = options.screen
    ? undefined
    : voiceTiming("live", (event) => {
        void bestEffort(
          "report voice timing",
          createSpaceRpc(options.spaceId ?? null).analytics.voiceTiming({
            ...event,
            surface: analyticsSurface(),
          }),
        );
      });
  let closed = false;
  let ready = false;
  /** The caller can speak while the call still connects; the link keeps that until then. */
  const speaksEarly = !options.screen && !options.botSpeaksFirst;
  let capture: Promise<boolean> | undefined;
  let heardEarly = false;
  let userMuted = false;
  let drainingReason: { farewell?: string } | null = null;
  let drainTimer: ReturnType<typeof setTimeout> | null = null;
  let stream: MediaStream | null = null;
  let audioCtx: AudioContext | null = null;
  let processor: ScriptProcessorNode | null = null;
  let sourceNode: MediaStreamAudioSourceNode | null = null;
  let nextPlayAt = 0;
  const playingSources = new Set<AudioBufferSourceNode>();
  let awayTimer: ReturnType<typeof setTimeout> | undefined;
  let awayCued = false;

  const playCue = (notes: number[]) => {
    if (!audioCtx) return;
    const oscillator = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    const start = audioCtx.currentTime;
    const end = start + notes.length * CUE_NOTE_S;
    notes.forEach((hz, index) => {
      oscillator.frequency.setValueAtTime(hz, start + index * CUE_NOTE_S);
    });
    gain.gain.setValueAtTime(CUE_GAIN, start);
    gain.gain.setTargetAtTime(0, end - CUE_NOTE_S / 2, CUE_NOTE_S / 8);
    oscillator.connect(gain);
    gain.connect(audioCtx.destination);
    oscillator.start(start);
    oscillator.stop(end);
  };

  const transcribe = options.transcribe;
  const stopCommand = /^(?:stop live control|stop controlling my computer)[.!?]*$/i;
  const utterance = transcribe ? liveUtterance() : undefined;
  let generation = 0;
  let recognizing = false;
  let approval: ScreenApproval | undefined;
  const waiting: { pcm: Uint8Array; prompt?: ScreenApproval }[] = [];

  function decide(id: string, allow: boolean) {
    if (!ready || !options.screen || approval?.id !== id) return;
    approval = undefined;
    link.send({ type: "decision", id, allow });
  }
  function discardSpeech() {
    generation++;
    if (recognizing && !closed) options.onPhase("listening");
    waiting.length = 0;
    utterance?.reset();
  }
  const stopCapture = () => {
    discardSpeech();
    processor?.disconnect();
    sourceNode?.disconnect();
    processor = null;
    sourceNode = null;
    if (stream) {
      for (const track of stream.getTracks()) track.stop();
      stream = null;
    }
  };

  const flushPlayback = () => {
    for (const node of playingSources) {
      try {
        node.stop();
        node.disconnect();
      } catch {
        // Already stopped.
      }
    }
    playingSources.clear();
    nextPlayAt = 0;
  };

  const teardown = (reason?: { error?: string; refusal?: string; farewell?: string }) => {
    if (closed) return;
    closed = true;
    timing?.finish(
      !reason ? "ended" : !ready ? "startup_failed" : reason.error ? "error" : "ended",
    );
    drainingReason = null;
    if (drainTimer) {
      clearTimeout(drainTimer);
      drainTimer = null;
    }
    flushPlayback();
    stopCapture();
    if (audioCtx) {
      void bestEffort("live-voice.close-audio-context", audioCtx.close());
      audioCtx = null;
    }
    clearTimeout(awayTimer);
    link.end();
    if (reason) {
      options.onClosed({ ...reason, beforeReady: !ready });
    }
  };

  const schedulePlayback = (base64Pcm: string) => {
    if (!audioCtx || closed) return;
    if (audioCtx.state === "suspended") void audioCtx.resume();
    const int16 = base64ToInt16(base64Pcm);
    if (int16.length === 0) return;
    const buffer = audioCtx.createBuffer(1, int16.length, VOICE_LIVE_SAMPLE_RATE);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < int16.length; i++) {
      channel[i] = int16[i]! / 32768;
    }
    const node = audioCtx.createBufferSource();
    node.buffer = buffer;
    const now = audioCtx.currentTime;
    const startAt = nextPlayAt > now ? nextPlayAt : now + PLAYBACK_LEAD_S;
    const rate = startAt - now > SPEED_BACKLOG_S ? speechRate.get() : 1;
    node.playbackRate.value = rate;
    node.connect(audioCtx.destination);
    nextPlayAt = startAt + buffer.duration / rate;
    playingSources.add(node);
    options.onPhase("speaking");
    node.onended = () => {
      playingSources.delete(node);
      if (closed) return;
      if (playingSources.size === 0) {
        if (drainingReason) {
          teardown(drainingReason);
        } else {
          options.onPhase("listening");
        }
      }
    };
    node.start(startAt);
  };

  async function recognize(pcm: Uint8Array, prompt?: ScreenApproval) {
    if (!transcribe) return;
    // The Mac accepts one utterance at a time. Preserve short follow-ups, but
    // never let a stalled recognizer build up a backlog of delayed actions.
    if (recognizing) {
      if (waiting.length < 2) waiting.push({ pcm, prompt });
      else {
        stopCapture();
        options.onMicError(
          t`Speech recognition fell behind. Restart Live to use the microphone again.`,
        );
      }
      return;
    }
    recognizing = true;
    const turn = ++generation;
    if (!prompt) link.send({ type: "recognizing", turn });
    options.onPhase("thinking");
    try {
      const text = (await bestEffort("live-voice.transcribe", transcribe(pcm))) ?? null;
      if (turn !== generation || closed || userMuted || options.isMuted()) return;
      options.onPhase("listening");
      if (text === null) {
        stopCapture();
        options.onMicError(
          t`On-device transcription is unavailable. Check your Mac’s speech language or turn off local transcription in Live control.`,
        );
        return;
      }
      if (!text.trim() || text.length > 2000) return;
      if (options.screen && stopCommand.test(text.trim())) {
        teardown({});
        return;
      }
      // A microphone cannot identify the speaker. Speech can cancel or redirect
      // the current request, but only the on-screen control can approve it.
      const answer = text
        .trim()
        .toLowerCase()
        .replace(/[.!?]+$/, "");
      if (prompt && prompt !== approval) return;
      if (answer === "cancel action") {
        if (prompt && !playingSources.size) decide(prompt.id, false);
        return;
      }
      if (
        /^allow \d+$/.test(answer) ||
        (approval && /^(?:allow\b|cancel$|yes$|no$|approve$|\d+$)/.test(answer))
      )
        return;
      flushPlayback();
      options.onHighlight?.("");
      options.onCaption?.("user", text);
      link.send({ type: "text", text, turn });
    } finally {
      recognizing = false;
      const next = waiting.shift();
      if (next && !closed && !userMuted && !options.isMuted())
        void recognize(next.pcm, next.prompt);
    }
  }

  const startCapture = async (): Promise<boolean> => {
    if (closed || !navigator.mediaDevices?.getUserMedia) {
      options.onMicError("Microphone access is not available in this browser.");
      if (!options.screen)
        teardown({ error: "Microphone access is not available in this browser." });
      return false;
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
      });
    } catch {
      if (!closed) {
        options.onMicError("Allow microphone access to talk.");
        if (!options.screen) teardown({ error: "Allow microphone access to talk." });
      }
      return false;
    }
    if (closed) {
      stopCapture();
      return false;
    }

    try {
      audioCtx ??= new AudioContext({ sampleRate: VOICE_LIVE_SAMPLE_RATE });
      if (audioCtx.state === "suspended") {
        // Bound resume() so browsers requiring a fresh gesture do not wedge call startup.
        await Promise.race([
          bestEffort("live-voice.resume-audio", audioCtx.resume()),
          new Promise<void>((resolve) => setTimeout(resolve, AUDIO_RESUME_TIMEOUT_MS)),
        ]);
      }
      sourceNode = audioCtx.createMediaStreamSource(stream);
      // ScriptProcessorNode works across all browsers and Electron without separate worklet bundling.
      // At 24 kHz live control sends ~21 ms of speech at a time to start observation sooner.
      processor = audioCtx.createScriptProcessor(options.screen ? 512 : 2048, 1, 1);
      const silentGain = audioCtx.createGain();
      silentGain.gain.value = 0;
      processor.onaudioprocess = (event) => {
        if (closed || !(ready || speaksEarly)) return;
        link.beat();
        if (userMuted || options.isMuted()) return;
        if (!ready && !heardEarly) {
          heardEarly = true;
          options.onMicReady();
        }
        const input = event.inputBuffer.getChannelData(0);
        const pcm = float32ToPcm16AtTargetRate(
          input,
          audioCtx?.sampleRate ?? VOICE_LIVE_SAMPLE_RATE,
          utterance ? 16000 : VOICE_LIVE_SAMPLE_RATE,
        );
        if (utterance) {
          const command = utterance.push(input, pcm);
          if (command) void recognize(command, approval);
          return;
        }
        timing?.mark("firstFrameMs");
        link.sendAudio(bytesToBase64(pcm));
      };
      sourceNode.connect(processor);
      processor.connect(silentGain);
      silentGain.connect(audioCtx.destination);
      if (options.screen) options.onMicReady();
      return true;
    } catch {
      if (options.screen) {
        stopCapture();
        options.onMicError("Could not initialize audio.");
      } else teardown({ error: "Could not initialize browser audio for live voice." });
      return false;
    }
  };

  const link = new LiveVoiceLink({
    onAudioSent: () => timing?.mark("firstUploadMs"),
    open: (resume) =>
      new WebSocket(
        buildLiveVoiceWsUrl({
          baseUrl: `${window.location.protocol}//${window.location.host}`,
          botId: options.botId,
          callId: options.callId,
          spaceId: options.spaceId,
          language: options.language,
          // A call about the screen ends with its connection, so nothing is done there unseen.
          ...(options.screen ? { screen: true } : { resume }),
        }),
      ),
    onAway: () => {
      options.onReconnecting(true);
      awayTimer = setTimeout(() => {
        awayCued = true;
        playCue(AWAY_NOTES_HZ);
      }, AWAY_CUE_MS);
    },
    onBack: () => {
      clearTimeout(awayTimer);
      if (awayCued) playCue(BACK_NOTES_HZ);
      awayCued = false;
      options.onReconnecting(false);
    },
    onLost: () => {
      if (closed) return;
      teardown({
        error: ready ? t`The connection to the call was lost` : t`Could not start the call`,
      });
    },
    onMessage: (msg) => {
      if (!closed) take(msg);
    },
  });

  const take = (msg: LiveVoiceLinkMessage) => {
    switch (msg.type) {
      case "select_screen":
        if (options.screen) link.send({ type: "screen", target: options.screen });
        return;
      case "text_accepted":
        options.onTextAccepted?.(msg.text);
        return;
      case "approval":
        utterance?.reset();
        approval = msg.action;
        options.onApproval?.(approval);
        return;
      case "ready":
        timing?.mark("readyMs");
        if (options.screen && !msg.screen)
          return teardown({ error: "Live control is unavailable on this server." });
        if (options.screen) {
          // Playback and typing are independent of the microphone permission prompt.
          try {
            audioCtx = new AudioContext({ sampleRate: VOICE_LIVE_SAMPLE_RATE });
          } catch {
            options.onMicError("Audio playback is unavailable.");
          }
          ready = true;
          options.onReady();
          if (audioCtx) void startCapture();
          return;
        }
        capture ??= startCapture();
        void capture.then((ok) => {
          if (!ok || closed) return;
          ready = true;
          link.playbackReady();
          options.onReady();
        });
        return;
      case "audio":
        timing?.mark("firstAudioReceivedMs");
        schedulePlayback(msg.payload);
        return;
      case "active_app":
        options.onApp?.(msg.name);
        return;
      case "highlight":
        options.onHighlight?.(msg.label, msg.window);
        return;
      case "speech_started":
        options.onHighlight?.("");
        flushPlayback();
        options.onPhase("listening");
        return;
      case "caption":
        options.onCaption?.(msg.speaker, msg.text);
        return;
      case "transcript":
        if (options.screen && msg.speaker === "user" && stopCommand.test(msg.text.trim())) {
          teardown({});
          return;
        }
        if (msg.speaker === "user" && msg.text.trim()) timing?.mark("firstTranscriptMs");
        options.onTranscript(msg.speaker, msg.text);
        return;
      case "phase":
        options.onPhase(msg.phase);
        return;
      case "time_limit":
        options.onTimeLimit?.(msg.endsAt);
        return;
      case "closed":
        // Let queued farewell audio finish playing before tearing down the AudioContext.
        if (!msg.error && playingSources.size > 0) {
          stopCapture();
          drainingReason = { farewell: msg.farewell };
          drainTimer = setTimeout(() => teardown(drainingReason ?? {}), FAREWELL_DRAIN_MS);
          return;
        }
        teardown({ error: msg.error, refusal: msg.error, farewell: msg.farewell });
        return;
    }
  };

  if (speaksEarly) capture = startCapture();

  return {
    decide,
    sendText(text) {
      if (ready && options.screen) {
        discardSpeech();
        options.onHighlight?.("");
        flushPlayback();
        link.send({ type: "text", text });
      }
    },
    setMuted(next) {
      if (next) discardSpeech();
      userMuted = next;
    },
    close() {
      teardown();
    },
  };
}
