import { t } from "@lingui/core/macro";
import type { LiveVoiceClientMessage, LiveVoiceServerMessage } from "@rakazo/contracts/voice-live";
import { VOICE_LIVE_SAMPLE_RATE, VOICE_LIVE_WS_PATH } from "@rakazo/contracts/voice-live";
import { AiConsentBlocked } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { ApiRequestContext } from "../api/api";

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
  onFallback: () => void;
  onEnd: () => void;
}

interface MobileLiveVoiceDeps {
  loadNative: () => Promise<NativeLiveAudioModule | null>;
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
  const base = params.apiBase.replace(/\/+$/, "");
  const wsBase = base.startsWith("https://")
    ? `wss://${base.slice("https://".length)}`
    : base.startsWith("http://")
      ? `ws://${base.slice("http://".length)}`
      : base;
  const url = new URL(`${wsBase}${VOICE_LIVE_WS_PATH}`);
  url.searchParams.set("botId", params.botId);
  url.searchParams.set("callId", params.callId);
  if (params.spaceId) url.searchParams.set("spaceId", params.spaceId);
  if (params.language) url.searchParams.set("language", params.language);
  return url.toString();
}

/**
 * Bidirectional 24 kHz PCM16 WebSocket + native full-duplex audio client for mobile live voice.
 * Falls back cleanly before `ready` if the live endpoint or native audio cannot start.
 */
export function startMobileLiveVoiceSession(
  host: MobileLiveVoiceHost,
  deps: MobileLiveVoiceDeps,
): LiveVoiceClient {
  let audio: NativeLiveAudioModule | null = null;
  const ensureConsent = deps.ensureConsent;
  const requestMicPermission = deps.requestMicPermission;
  const createWebSocket = deps.createWebSocket ?? defaultCreateWebSocket;

  const controller = new AbortController();
  let closed = false;
  let ready = false;
  let playing = false;
  let userMuted = false;
  let drainingReason: { farewell?: string } | null = null;
  let drainTimer: ReturnType<typeof setTimeout> | null = null;
  let ws: LiveVoiceSocket | null = null;
  let audioSub: LiveAudioSubscription | null = null;
  let drainedSub: LiveAudioSubscription | null = null;
  let audioStarted = false;

  const send = (msg: LiveVoiceClientMessage) => {
    if (closed || !ws || ws.readyState !== WebSocket.OPEN) return;
    if (msg.type === "audio" && ws.bufferedAmount > MAX_UPLOAD_BUFFERED_BYTES) return;
    ws.send(JSON.stringify(msg));
  };

  const teardown = (reason?: { error?: string; farewell?: string; allowFallback?: boolean }) => {
    if (closed) return;
    closed = true;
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
    if (audioStarted && audio) {
      audioStarted = false;
      void bestEffort("live-voice.stop-native-audio", audio.stop());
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
    if (!reason || !host.isActive()) return;
    if (!ready && reason.allowFallback !== false) {
      host.onFallback();
      return;
    }
    if (reason.error) host.onUpdate({ caption: reason.error });
    host.onEnd();
  };

  const startNativeAudio = async (): Promise<boolean> => {
    if (closed || !audio) {
      teardown({ error: t`Live voice audio is unavailable on this device.` });
      return false;
    }
    try {
      audioSub = audio.addListener("onAudio", ({ base64 }) => {
        if (closed || !ready || userMuted || host.isMuted() || !base64) return;
        send({ type: "audio", payload: base64 });
      });
      drainedSub = audio.addListener("onPlaybackDrained", () => {
        playing = false;
        if (closed || !host.isActive()) return;
        if (drainingReason) {
          teardown(drainingReason);
        } else {
          host.onUpdate({ phase: "listening" });
        }
      });
      await audio.start(VOICE_LIVE_SAMPLE_RATE);
      if (closed) {
        void bestEffort("live-voice.stop-late-audio", audio.stop());
        return false;
      }
      audioStarted = true;
      audio.setMuted(userMuted || host.isMuted());
      return true;
    } catch {
      teardown({ error: t`Could not start live voice audio.` });
      return false;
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
          void startNativeAudio().then((ok) => {
            if (!ok || closed || !host.isActive()) return;
            ready = true;
            host.onUpdate({ phase: "listening", caption: "" });
          });
          return;
        case "audio":
          if (!audioStarted || !audio) return;
          playing = true;
          audio.play(msg.payload);
          if (host.isActive()) host.onUpdate({ phase: "speaking" });
          return;
        case "speech_started":
          playing = false;
          audio?.flush();
          if (host.isActive()) host.onUpdate({ phase: "listening" });
          return;
        case "transcript": {
          const trimmed = msg.text.trim();
          if (!host.isActive() || !trimmed) return;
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
        teardown({ error: ready ? undefined : t`Could not connect to live voice.` });
      }
    };
  };

  void boot();

  return {
    setMuted(next) {
      userMuted = next;
      if (audioStarted) audio?.setMuted(next);
    },
    close() {
      teardown();
    },
  };
}
