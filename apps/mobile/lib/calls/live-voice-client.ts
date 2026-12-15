import { t } from "@lingui/core/macro";
import type { LiveVoiceResume } from "@rakazo/contracts/voice-live";
import { buildLiveVoiceWsUrl, VOICE_LIVE_SAMPLE_RATE } from "@rakazo/contracts/voice-live";
import type { LiveVoiceLinkMessage, LiveVoiceSocket } from "@rakazo/core";
import { AiConsentBlocked, LiveVoiceLink } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { ApiRequestContext } from "../api/api";
import { AWAY_NOTES_HZ, BACK_NOTES_HZ, cueAudio } from "./live-voice-cues";

const FAREWELL_DRAIN_MS = 4_000;
/** A connection that is back sooner than this needs no sound about it. */
const AWAY_CUE_MS = 1_000;

interface LiveAudioSubscription {
  remove(): void;
}

export interface NativeLiveAudioModule {
  start(sampleRate: number): Promise<void>;
  play(base64: string): void;
  flush(): void;
  setMuted(muted: boolean): void;
  stop(): Promise<void>;
  /** Comes all the time the microphone runs, also in the background; empty while muted. */
  addListener(
    event: "onAudio",
    listener: (payload: { base64: string }) => void,
  ): LiveAudioSubscription;
  /** `onFailed`: the system took the sound away and it did not come back. */
  addListener(event: "onPlaybackDrained" | "onFailed", listener: () => void): LiveAudioSubscription;
}

export interface LiveVoiceClient {
  setMuted(muted: boolean): void;
  close(): void;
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
    /** The connection is lost and the call is being taken back. */
    reconnecting?: boolean;
    exchange?: { role: "user" | "bot"; text: string };
  }) => void;
  /** Waits until the system lets the call's sound start, for a call its own screen took. */
  audioReady?: () => Promise<void>;
  /** The call can talk: its sound runs and the server is connected. */
  onStarted: () => void;
  onConsentBlocked: (error: AiConsentBlocked) => void;
  /** Live voice did not start, and why. */
  onFallback: (reason?: string) => void;
  /** The call is over; `error` says why when it broke off. */
  onEnd: (error?: string) => void;
}

interface MobileLiveVoiceDeps {
  loadNative: () => Promise<NativeLiveAudioModule | null>;
  ensureConsent: (context: ApiRequestContext) => Promise<void>;
  requestMicPermission: (signal: AbortSignal) => Promise<{ granted: boolean }>;
  callSoundsEnabled: () => Promise<boolean>;
  createWebSocket?: (url: string, headers: Record<string, string>) => LiveVoiceSocket;
}

export function liveVoiceWsUrl(params: {
  apiBase: string;
  botId: string;
  callId: string;
  spaceId?: string | null;
  language?: string;
  resume?: LiveVoiceResume;
}): string {
  return buildLiveVoiceWsUrl({
    baseUrl: params.apiBase,
    botId: params.botId,
    callId: params.callId,
    spaceId: params.spaceId,
    language: params.language,
    resume: params.resume,
  });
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
  let link: LiveVoiceLink | null = null;
  let callSounds = true;
  let awayAt: number | null = null;
  let awayCued = false;
  let audioSubs: LiveAudioSubscription[] = [];
  let audioStarted = false;

  /**
   * Says that the connection is lost, once the bot's speech has played out. Runs with the
   * microphone, not on a timer: timers stop on a locked Android phone, and on an iPhone no cue is
   * left waiting while another call or Siri has the sound.
   */
  const cueAway = () => {
    if (awayAt === null || awayCued || playing || Date.now() - awayAt < AWAY_CUE_MS) return;
    awayCued = true;
    if (callSounds) audio?.play(cueAudio(AWAY_NOTES_HZ));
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
    for (const sub of audioSubs) sub.remove();
    audioSubs = [];
    if (audioStarted && audio) {
      audioStarted = false;
      void bestEffort("live-voice.stop-native-audio", audio.stop());
    }
    link?.end();
    if (!reason || !host.isActive()) return;
    if (!ready && reason.allowFallback !== false) {
      host.onFallback(reason.error);
      return;
    }
    host.onEnd(reason.error);
  };

  const startNativeAudio = async (): Promise<boolean> => {
    if (closed || !audio) {
      teardown({ error: t`Live voice audio is unavailable on this device.` });
      return false;
    }
    try {
      await host.audioReady?.();
      if (closed) return false;
      audioSubs = [
        audio.addListener("onAudio", ({ base64 }) => {
          if (closed) return;
          link?.beat();
          cueAway();
          if (!ready || userMuted || host.isMuted() || !base64) return;
          link?.sendAudio(base64);
        }),
        audio.addListener("onPlaybackDrained", () => {
          const spoke = playing;
          playing = false;
          // A cue leaves the phase as it was.
          if (closed || !spoke || !host.isActive()) return;
          if (drainingReason) {
            teardown(drainingReason);
          } else {
            host.onUpdate({ phase: "listening" });
          }
        }),
        audio.addListener("onFailed", () => {
          teardown({ error: t`The call ended because its sound was interrupted.` });
        }),
      ];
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
    const [native, sounds] = await Promise.all([
      bestEffort("live-voice.load-native-audio", deps.loadNative()),
      bestEffort("live-voice.load-call-sounds", deps.callSoundsEnabled()),
    ]);
    audio = native ?? null;
    callSounds = sounds ?? true;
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
    const headers: Record<string, string> = {
      origin: "rakazo://",
      ...host.requestContext.headers,
    };

    const onMessage = (msg: LiveVoiceLinkMessage) => {
      if (closed) return;
      switch (msg.type) {
        case "ready":
          void startNativeAudio().then((ok) => {
            if (!ok || closed || !host.isActive()) return;
            ready = true;
            host.onStarted();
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

    try {
      link = new LiveVoiceLink({
        open: (resume) =>
          createWebSocket(
            liveVoiceWsUrl({
              apiBase: host.requestContext.apiBase,
              botId: host.botId,
              callId: host.callId,
              spaceId,
              language: host.language,
              resume,
            }),
            headers,
          ),
        onAway: () => {
          awayAt = Date.now();
          if (host.isActive()) host.onUpdate({ reconnecting: true });
        },
        onBack: () => {
          if (awayCued && callSounds) audio?.play(cueAudio(BACK_NOTES_HZ));
          awayAt = null;
          awayCued = false;
          if (host.isActive()) host.onUpdate({ reconnecting: false });
        },
        onLost: () => {
          teardown({
            error: ready ? t`The connection to the call was lost` : t`Could not start the call`,
          });
        },
        onMessage,
      });
    } catch {
      teardown({ error: t`Could not start the call` });
    }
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
