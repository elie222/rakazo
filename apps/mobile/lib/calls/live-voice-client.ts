import { t } from "@lingui/core/macro";
import type { VoiceTiming } from "@rakazo/contracts";
import type { LiveVoiceClientMessage, LiveVoiceServerMessage } from "@rakazo/contracts/voice-live";
import { buildLiveVoiceWsUrl, VOICE_LIVE_SAMPLE_RATE } from "@rakazo/contracts/voice-live";
import { AiConsentBlocked, voiceTiming } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { ApiRequestContext } from "../api/api";
import { reportMobileError } from "../platform/monitoring";

const RESTART_CAPTURE_MS = 1_000;
const FIRST_AUDIO_MS = 3_000;
const FAREWELL_DRAIN_MS = 4_000;
const MAX_UPLOAD_BUFFERED_BYTES = 256 * 1024;

interface LiveAudioSubscription {
  remove(): void;
}

export interface NativeLiveAudioModule {
  start(sampleRate: number): Promise<void>;
  play(base64: string): void;
  flush(): void;
  setMuted(muted: boolean): void;
  stop(): Promise<void>;
  addListener(
    event: "onAudio",
    listener: (payload: { base64: string }) => void,
  ): LiveAudioSubscription;
  addListener(event: "onPlaybackDrained", listener: () => void): LiveAudioSubscription;
}

export interface LiveVoiceClient {
  setMuted(muted: boolean): void;
  close(): void;
}

export interface LiveVoiceSocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: (() => void) | null;
  onclose: (() => void) | null;
  send(data: string): void;
  close(code?: number): void;
}

function defaultCreateWebSocket(url: string, headers: Record<string, string>): LiveVoiceSocket {
  // React Native's WebSocket accepts a 3rd `{ headers }` option that DOM lib.dom.d.ts omits.
  return Reflect.construct(WebSocket, [url, undefined, { headers }]) as LiveVoiceSocket;
}

export interface MobileLiveVoiceHost {
  botId: string;
  callId: string;
  requestContext: ApiRequestContext;
  language?: string;
  isActive: () => boolean;
  isMuted: () => boolean;
  onUpdate: (patch: {
    phase?: "listening" | "thinking" | "speaking";
    caption?: string;
    heard?: string;
    muted?: boolean;
    exchange?: { role: "user" | "bot"; text: string };
  }) => void;
  onConsentBlocked: (error: AiConsentBlocked) => void;
  /** Live voice did not start, and why. */
  onFallback: (reason?: string) => void;
  /** The call is over; `error` says why when it broke off. */
  onEnd: (error?: string) => void;
}

interface MobileLiveVoiceDeps {
  reportTiming?: (event: VoiceTiming) => void;
  loadNative: () => Promise<NativeLiveAudioModule | null>;
  restartStalledCapture?: boolean;
  ensureConsent: (context: ApiRequestContext) => Promise<void>;
  requestMicPermission: (signal: AbortSignal) => Promise<{ granted: boolean }>;
  createWebSocket?: (url: string, headers: Record<string, string>) => LiveVoiceSocket;
}

export function liveVoiceWsUrl(params: {
  apiBase: string;
  botId: string;
  callId: string;
  spaceId?: string | null;
  language?: string;
}): string {
  return buildLiveVoiceWsUrl({
    baseUrl: params.apiBase,
    botId: params.botId,
    callId: params.callId,
    spaceId: params.spaceId,
    language: params.language,
  });
}

/**
 * Bidirectional 24 kHz PCM16 WebSocket + native full-duplex audio client for mobile live voice.
 * Falls back if connection or native capture fails before the first audio frame.
 */
export function startMobileLiveVoiceSession(
  host: MobileLiveVoiceHost,
  deps: MobileLiveVoiceDeps,
): LiveVoiceClient {
  const timing = deps.reportTiming && voiceTiming("live", deps.reportTiming);
  let audio: NativeLiveAudioModule | null = null;
  const ensureConsent = deps.ensureConsent;
  const requestMicPermission = deps.requestMicPermission;
  const createWebSocket = deps.createWebSocket ?? defaultCreateWebSocket;

  const controller = new AbortController();
  let closed = false;
  let sentAudio = false;
  let captured = false;
  let restarted = false;
  let nativeMuted: boolean | undefined;
  let restartTimer: ReturnType<typeof setTimeout> | undefined;
  let captureTimer: ReturnType<typeof setTimeout> | undefined;
  const clearCaptureTimer = () => {
    clearTimeout(restartTimer);
    clearTimeout(captureTimer);
    captureTimer = undefined;
  };
  let playing = false;
  let userMuted = false;
  let drainingReason: { farewell?: string } | null = null;
  let drainTimer: ReturnType<typeof setTimeout> | null = null;
  let ws: LiveVoiceSocket | null = null;
  let audioSub: LiveAudioSubscription | null = null;
  let drainedSub: LiveAudioSubscription | null = null;
  let audioStarted = false;

  const sendAudio = (payload: string) => {
    captured = true;
    if (closed || !ws || ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > MAX_UPLOAD_BUFFERED_BYTES) return;
    ws.send(JSON.stringify({ type: "audio", payload } satisfies LiveVoiceClientMessage));
    if (sentAudio) return;
    sentAudio = true;
    timing?.mark("firstUploadMs");
    clearCaptureTimer();
    if (!playing) host.onUpdate({ phase: "listening", caption: "" });
  };

  const teardown = (reason?: { error?: string; farewell?: string; allowFallback?: boolean }) => {
    if (closed) return;
    closed = true;
    clearCaptureTimer();
    playing = false;
    drainingReason = null;
    controller.abort();
    if (drainTimer) {
      clearTimeout(drainTimer);
      drainTimer = null;
    }
    audioSub?.remove();
    audioSub = null;
    drainedSub?.remove();
    drainedSub = null;
    let stopping: Promise<void> | undefined;
    if (audioStarted && audio) {
      audioStarted = false;
      stopping = bestEffort("live-voice.stop-native-audio", audio.stop());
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
    if (!reason || !host.isActive()) {
      timing?.finish("ended");
      return;
    }
    if (reason.allowFallback === true || (!stopping && reason.allowFallback !== false)) {
      timing?.finish(stopping ? "no_audio" : "startup_failed");
      // The regular recorder must not compete with the live audio session.
      if (stopping) {
        void stopping.then(() => {
          if (host.isActive()) host.onFallback(t`Could not hear that. Please say it again.`);
        });
      } else host.onFallback(reason.error);
      return;
    }
    timing?.finish(reason.error ? "error" : "ended");
    host.onEnd(reason.error);
  };

  // PCM frames arrive even in silence. A successful engine start alone does not prove capture.
  const syncCapture = () => {
    if (closed || drainingReason || !audioStarted || !audio) return;
    const muted = userMuted || host.isMuted();
    // Every native mute write invalidates frames in flight, even if the value is unchanged.
    if (nativeMuted !== muted) {
      audio.setMuted(muted);
      nativeMuted = muted;
    }
    if (muted) clearCaptureTimer();
    else if (!playing && !sentAudio && !captureTimer) {
      if (deps.restartStalledCapture && !restarted && !captured) {
        // On iOS start replaces the engine on its serial queue and preserves mute state.
        // Keep the socket and the original fallback deadline. Never interrupt a greeting.
        restartTimer = setTimeout(() => {
          if (
            closed ||
            !audio ||
            captured ||
            playing ||
            drainingReason ||
            userMuted ||
            host.isMuted() ||
            !host.isActive()
          )
            return;
          restarted = true;
          void audio.start(VOICE_LIVE_SAMPLE_RATE).catch((error) => {
            if (closed) return;
            reportMobileError(error, "voice.microphone", { source: "live-capture" });
            teardown({ allowFallback: true });
          });
        }, RESTART_CAPTURE_MS);
      }
      captureTimer = setTimeout(() => {
        captureTimer = undefined;
        if (closed || !host.isActive() || host.isMuted() || userMuted || playing) return;
        reportMobileError(
          new Error("Live voice started without sending audio"),
          "voice.microphone",
          {
            source: "live-capture",
          },
        );
        teardown({ allowFallback: true });
      }, FIRST_AUDIO_MS);
    }
  };

  const finishPlayback = () => {
    playing = false;
    if (closed || !host.isActive()) return;
    if (drainingReason) {
      teardown(drainingReason);
      return;
    }
    // Give capture its full startup window after a greeting.
    if (sentAudio) host.onUpdate({ phase: "listening" });
    else {
      host.onUpdate({ phase: "thinking" });
      syncCapture();
    }
  };

  const startNativeAudio = async (): Promise<void> => {
    if (closed || !audio) {
      teardown({ error: t`Live voice audio is unavailable on this device.` });
      return;
    }
    try {
      audioSub = audio.addListener("onAudio", ({ base64 }) => {
        if (closed || !audioStarted || userMuted || !host.isActive() || host.isMuted() || !base64)
          return;
        timing?.mark("firstFrameMs");
        sendAudio(base64);
      });
      drainedSub = audio.addListener("onPlaybackDrained", finishPlayback);
      await audio.start(VOICE_LIVE_SAMPLE_RATE);
      if (closed) {
        void bestEffort("live-voice.stop-late-audio", audio.stop());
        return;
      }
      audioStarted = true;
      syncCapture();
    } catch {
      teardown({ error: t`Could not start live voice audio.` });
      return;
    }
  };

  const boot = async () => {
    audio = (await bestEffort("live-voice.load-native-audio", deps.loadNative())) ?? null;
    if (closed || !host.isActive()) return;
    if (!audio) {
      teardown({ error: t`Live voice audio is unavailable on this device.` });
      return;
    }
    try {
      await ensureConsent(host.requestContext);
    } catch (error) {
      if (closed || !host.isActive()) return;
      if (error instanceof AiConsentBlocked) {
        timing?.finish("consent_blocked");
        closed = true;
        controller.abort();
        host.onConsentBlocked(error);
        return;
      }
      teardown({ error: t`Could not verify voice consent.` });
      return;
    }
    if (closed || !host.isActive()) return;

    const permission = await requestMicPermission(controller.signal).catch(() => ({
      granted: false,
    }));
    if (closed || !host.isActive()) return;
    if (!permission.granted) {
      host.onUpdate({ caption: t`Allow microphone access to call a bot.`, muted: true });
      teardown({ error: t`Allow microphone access to call a bot.`, allowFallback: false });
      return;
    }

    const spaceId = host.requestContext.headers["x-rakazo-space-id"];
    const url = liveVoiceWsUrl({
      apiBase: host.requestContext.apiBase,
      botId: host.botId,
      callId: host.callId,
      spaceId,
      language: host.language,
    });
    const headers: Record<string, string> = {
      origin: "rakazo://",
      ...host.requestContext.headers,
    };

    try {
      ws = createWebSocket(url, headers);
    } catch {
      teardown({ error: t`Could not connect to live voice.` });
      return;
    }

    ws.onmessage = (event) => {
      if (closed || typeof event.data !== "string") return;
      let msg: LiveVoiceServerMessage;
      try {
        msg = JSON.parse(event.data) as LiveVoiceServerMessage;
      } catch {
        return;
      }
      switch (msg.type) {
        case "ready":
          timing?.mark("readyMs");
          void startNativeAudio();
          return;
        case "audio":
          timing?.mark("firstAudioReceivedMs");
          if (!audioStarted || !audio) return;
          if (!playing) clearCaptureTimer();
          playing = true;
          audio.play(msg.payload);
          if (host.isActive()) host.onUpdate({ phase: "speaking" });
          return;
        case "speech_started":
          audio?.flush();
          finishPlayback();
          return;
        case "transcript": {
          const trimmed = msg.text.trim();
          if (!host.isActive() || !trimmed) return;
          if (msg.speaker === "user") timing?.mark("firstTranscriptMs");
          host.onUpdate({
            ...(msg.speaker === "bot" ? { caption: trimmed } : { heard: trimmed }),
            exchange: { role: msg.speaker, text: trimmed },
          });
          return;
        }
        case "phase":
          if (host.isActive()) host.onUpdate({ phase: msg.phase });
          return;
        case "closed":
          if (!msg.error && playing) {
            audio?.setMuted(true);
            drainingReason = { farewell: msg.farewell };
            drainTimer = setTimeout(() => teardown(drainingReason ?? {}), FAREWELL_DRAIN_MS);
            return;
          }
          teardown({ error: msg.error, farewell: msg.farewell });
          return;
      }
    };
    ws.onerror = () => {
      if (!closed && !drainingReason) teardown({ error: t`Live voice connection lost.` });
    };
    ws.onclose = () => {
      if (!closed && !drainingReason) {
        teardown({ error: audioStarted ? undefined : t`Could not connect to live voice.` });
      }
    };
  };

  void boot();

  return {
    setMuted(next) {
      userMuted = next;
      syncCapture();
    },
    close() {
      teardown();
    },
  };
}
