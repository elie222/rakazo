import type {
  LiveScreenTarget,
  LiveVoiceClientMessage,
  LiveVoiceServerMessage,
  ScreenApproval,
} from "@rakazo/contracts/voice-live";
import { buildLiveVoiceWsUrl, VOICE_LIVE_SAMPLE_RATE } from "@rakazo/contracts/voice-live";
import { bytesToBase64, voiceTiming } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { analyticsSurface } from "../platform/desktop.js";
import { createSpaceRpc } from "../query/rpc.js";
import { speechRate } from "./speech-rate-preference.js";

const FAREWELL_DRAIN_MS = 4_000;
const MAX_UPLOAD_BUFFERED_BYTES = 256 * 1024;
const AUDIO_RESUME_TIMEOUT_MS = 500;
/** Head start of speech after silence, so a chunk that arrives late leaves no gap. */
const PLAYBACK_LEAD_S = 0.08;
/** Audio waiting to play beyond this came faster than real time, so its speed can change. */
const SPEED_BACKLOG_S = 0.25;

export interface LiveVoiceClient {
  decide?(id: string, allow: boolean): void;
  setMuted(muted: boolean): void;
  sendText(text: string): void;
  close(): void;
}

interface LiveVoiceSessionHost {
  screen?: LiveScreenTarget;
  onTextAccepted?: (text: string) => void;
  onApproval?: (action?: ScreenApproval) => void;
  onHighlight?: (label: string, window?: string) => void;
  botId: string;
  callId: string;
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
    onTextAccepted: host.onTextAccepted,
    onApproval: host.onApproval,
    onHighlight: host.onHighlight,
    botId: host.botId,
    callId: host.callId,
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
    onTranscript: (role, text) => {
      const trimmed = text.trim();
      if (!host.isActive() || !trimmed) return;
      host.onUpdate({
        ...(role === "bot" ? { caption: trimmed } : { heard: trimmed }),
        exchange: { role, text: trimmed },
      });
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
  onTextAccepted?: (text: string) => void;
  onApproval?: (action?: ScreenApproval) => void;
  onHighlight?: (label: string, window?: string) => void;
  botId: string;
  callId: string;
  spaceId?: string | null;
  language?: string;
  isMuted: () => boolean;
  onReady: () => void;
  onPhase: (phase: "listening" | "thinking" | "speaking") => void;
  onTranscript: (speaker: "user" | "bot", text: string) => void;
  onClosed: (reason?: {
    error?: string;
    refusal?: string;
    farewell?: string;
    beforeReady: boolean;
  }) => void;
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

function liveVoiceWsUrl(params: {
  screen?: LiveScreenTarget;
  botId: string;
  callId: string;
  spaceId?: string | null;
  language?: string;
}): string {
  const { screen, ...call } = params;
  return buildLiveVoiceWsUrl({
    baseUrl: `${window.location.protocol}//${window.location.host}`,
    ...call,
    screen: Boolean(screen),
  });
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
  let userMuted = false;
  let drainingReason: { farewell?: string } | null = null;
  let drainTimer: ReturnType<typeof setTimeout> | null = null;
  let ws: WebSocket | null = null;
  let stream: MediaStream | null = null;
  let audioCtx: AudioContext | null = null;
  let processor: ScriptProcessorNode | null = null;
  let sourceNode: MediaStreamAudioSourceNode | null = null;
  let nextPlayAt = 0;
  const playingSources = new Set<AudioBufferSourceNode>();

  const send = (msg: LiveVoiceClientMessage) => {
    if (closed || !ws || ws.readyState !== WebSocket.OPEN) return;
    if (msg.type === "audio" && ws.bufferedAmount > MAX_UPLOAD_BUFFERED_BYTES) return;
    ws.send(JSON.stringify(msg));
    if (msg.type === "audio") timing?.mark("firstUploadMs");
  };

  const stopCapture = () => {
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
    if (ws) {
      const socket = ws;
      ws = null;
      if (socket.readyState === WebSocket.OPEN) {
        try {
          socket.send(JSON.stringify({ type: "end" } satisfies LiveVoiceClientMessage));
        } catch {
          // Ignore send failure during close.
        }
        socket.close(1000);
      } else if (socket.readyState === WebSocket.CONNECTING) {
        socket.close();
      }
    }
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
        if (closed || !ready || userMuted || options.isMuted()) return;
        const input = event.inputBuffer.getChannelData(0);
        const pcm = float32ToPcm16AtTargetRate(
          input,
          audioCtx?.sampleRate ?? VOICE_LIVE_SAMPLE_RATE,
          VOICE_LIVE_SAMPLE_RATE,
        );
        timing?.mark("firstFrameMs");
        send({ type: "audio", payload: bytesToBase64(pcm) });
      };
      sourceNode.connect(processor);
      processor.connect(silentGain);
      silentGain.connect(audioCtx.destination);
      return true;
    } catch {
      if (options.screen) {
        stopCapture();
        options.onMicError("Could not initialize audio.");
      } else teardown({ error: "Could not initialize browser audio for live voice." });
      return false;
    }
  };

  ws = new WebSocket(liveVoiceWsUrl(options));
  ws.onmessage = (event) => {
    if (closed || typeof event.data !== "string") return;
    let msg: LiveVoiceServerMessage;
    try {
      msg = JSON.parse(event.data) as LiveVoiceServerMessage;
    } catch {
      return;
    }
    switch (msg.type) {
      case "select_screen":
        if (options.screen) send({ type: "screen", target: options.screen });
        return;
      case "text_accepted":
        options.onTextAccepted?.(msg.text);
        return;
      case "approval":
        options.onApproval?.(msg.action);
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
        void startCapture().then((ok) => {
          if (!ok || closed) return;
          ready = true;
          options.onReady();
        });
        return;
      case "audio":
        timing?.mark("firstAudioReceivedMs");
        schedulePlayback(msg.payload);
        return;
      case "highlight":
        options.onHighlight?.(msg.label, msg.window);
        return;
      case "speech_started":
        options.onHighlight?.("");
        flushPlayback();
        options.onPhase("listening");
        return;
      case "transcript":
        if (msg.speaker === "user" && msg.text.trim()) timing?.mark("firstTranscriptMs");
        options.onTranscript(msg.speaker, msg.text);
        return;
      case "phase":
        options.onPhase(msg.phase);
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
  ws.onerror = () => {
    if (!closed && !drainingReason) teardown({ error: "Live voice connection lost." });
  };
  ws.onclose = () => {
    if (!closed && !drainingReason) {
      if (ready && options.screen) teardown({ error: "Live voice connection lost." });
      else teardown({ error: ready ? undefined : "Could not connect to live voice." });
    }
  };

  return {
    decide(id, allow) {
      if (ready && options.screen) send({ type: "decision", id, allow });
    },
    sendText(text) {
      if (ready && options.screen) {
        options.onHighlight?.("");
        flushPlayback();
        send({ type: "text", text });
      }
    },
    setMuted(next) {
      userMuted = next;
    },
    close() {
      teardown();
    },
  };
}
