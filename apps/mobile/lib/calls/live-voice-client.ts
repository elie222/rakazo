import { t } from "@lingui/core/macro";
import type { VoiceTiming } from "@rakazo/contracts";
import type { LiveVoicePlayer, LiveVoiceResume } from "@rakazo/contracts/voice-live";
import { buildLiveVoiceWsUrl, VOICE_LIVE_SAMPLE_RATE } from "@rakazo/contracts/voice-live";
import type { LiveVoiceLinkMessage, LiveVoiceSocket } from "@rakazo/core";
import { AiConsentBlocked, LiveVoiceLink, voiceTiming } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { ApiRequestContext } from "../api/api";
import { serverHeaders } from "../api/server-headers";
import { reportMobileError } from "../platform/monitoring";
import { liveTurnTiming } from "./live-turn-timing";
import { AWAY_NOTES_HZ, BACK_NOTES_HZ, cueAudio, RING_NOTES_HZ } from "./live-voice-cues";

const RESTART_CAPTURE_MS = 1_000;
const FIRST_AUDIO_MS = 3_000;
const FAREWELL_DRAIN_MS = 4_000;
/** A connection that is back sooner than this needs no sound about it. */
const AWAY_CUE_MS = 1_000;
/** Gap between ringing cues while an outgoing call connects. */
const RING_CUE_MS = 2_000;

interface LiveAudioSubscription {
  remove(): void;
}

export interface NativeLiveAudioModule {
  supportsTurnTiming?: boolean;
  /** Whether `play` takes `pauseMs`; a module that does not know it refuses the call. */
  supportsPauses?: boolean;
  /** Whether `onPlaybackGap` comes for each gap in the speech it plays. */
  reportsGaps?: boolean;
  start(sampleRate: number): Promise<void>;
  play(base64: string, pauseMs?: number): void;
  flush(): void;
  setMuted(muted: boolean): void;
  stop(): Promise<void>;
  /** Comes all the time the microphone runs, also in the background; empty while muted. */
  addListener(
    event: "onAudio",
    listener: (payload: { base64: string; voiced?: boolean; duckedMs?: number }) => void,
  ): LiveAudioSubscription;
  addListener(
    event: "onPlaybackGap",
    listener: (payload: { ms: number; lateMs: number }) => void,
  ): LiveAudioSubscription;
  /** `onFailed`: the system took the sound away and it did not come back. */
  addListener(
    event: "onPlaybackStarted" | "onPlaybackDrained" | "onFailed",
    listener: () => void,
  ): LiveAudioSubscription;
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
    /** Where the call ends because its credits allow no more; undefined clears it. */
    endsAt?: string;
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
  reportTiming?: (event: VoiceTiming) => void;
  loadNative: () => Promise<NativeLiveAudioModule | null>;
  warmMicrophone?: boolean;
  restartStalledCapture?: boolean;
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
  player?: LiveVoicePlayer;
}): string {
  return buildLiveVoiceWsUrl({
    baseUrl: params.apiBase,
    botId: params.botId,
    callId: params.callId,
    spaceId: params.spaceId,
    language: params.language,
    resume: params.resume,
    player: params.player,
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
  const timing = deps.reportTiming && voiceTiming("live", deps.reportTiming);
  const turn = deps.reportTiming && liveTurnTiming(deps.reportTiming);
  let provider: string | undefined;
  let starting: Promise<void> | undefined;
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
  let link: LiveVoiceLink | null = null;
  let callSounds = false;
  let ringTimer: ReturnType<typeof setInterval> | null = null;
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
  /** Rings while the live session connects; stops the moment it is ready or the call ends. */
  const stopRinging = () => {
    if (ringTimer) clearInterval(ringTimer);
    ringTimer = null;
  };
  const startRinging = () => {
    if (ringTimer || closed || provider !== undefined) return;
    const ring = () => {
      if (closed || provider !== undefined) {
        stopRinging();
        return;
      }
      if (callSounds) audio?.play(cueAudio(RING_NOTES_HZ));
    };
    ring();
    ringTimer = setInterval(ring, RING_CUE_MS);
  };

  const teardown = (reason?: { error?: string; farewell?: string; allowFallback?: boolean }) => {
    if (closed) return;
    closed = true;
    stopRinging();
    clearCaptureTimer();
    playing = false;
    drainingReason = null;
    controller.abort();
    if (drainTimer) {
      clearTimeout(drainTimer);
      drainTimer = null;
    }
    for (const sub of audioSubs) sub.remove();
    audioSubs = [];
    const active = audioStarted && provider !== undefined;
    let stopping = starting;
    if (audioStarted && audio) {
      audioStarted = false;
      stopping = bestEffort("live-voice.stop-native-audio", audio.stop());
    }
    link?.end();
    if (!reason || !host.isActive()) {
      timing?.finish("ended");
      return;
    }
    if (reason.allowFallback === true || (!active && reason.allowFallback !== false)) {
      timing?.finish(active ? "no_audio" : "startup_failed");
      // The regular recorder must not compete with the live audio session.
      if (stopping) {
        void stopping.then(() => {
          if (host.isActive())
            host.onFallback(active ? t`Could not hear that. Please say it again.` : reason.error);
        });
      } else host.onFallback(reason.error);
      return;
    }
    timing?.finish(reason.error ? "error" : "ended");
    host.onEnd(reason.error);
  };

  // PCM frames arrive even in silence. A successful engine start alone does not prove capture.
  const syncCapture = () => {
    if (closed || drainingReason || !audioStarted || provider === undefined || !audio) return;
    const muted = userMuted || host.isMuted();
    // Every native mute write invalidates frames in flight, even if the value is unchanged.
    if (nativeMuted !== muted) {
      audio.setMuted(muted);
      nativeMuted = muted;
    }
    if (muted) {
      turn?.reset();
      clearCaptureTimer();
    } else if (!playing && !sentAudio && !captureTimer) {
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

  const activate = () => {
    if (closed || !audioStarted || provider === undefined) return;
    syncCapture();
    if (host.isActive()) {
      link?.playbackReady();
      host.onStarted();
    }
  };

  const startNativeAudio = async (): Promise<void> => {
    if (closed || !audio) {
      teardown({ error: t`Live voice audio is unavailable on this device.` });
      return;
    }
    try {
      await host.audioReady?.();
      if (closed) return;
      audioSubs = [
        audio.addListener("onAudio", ({ base64, voiced, duckedMs }) => {
          if (closed) return;
          link?.beat();
          cueAway();
          if (
            !audioStarted ||
            provider === undefined ||
            userMuted ||
            !host.isActive() ||
            host.isMuted() ||
            !base64
          )
            return;
          if (duckedMs !== undefined) {
            deps.reportTiming?.({ mode: "live_turn", outcome: "ducked", elapsedMs: duckedMs });
          }
          timing?.mark("firstFrameMs");
          captured = true;
          if (!link?.sendAudio(base64)) return;
          if (voiced && !playing && awayAt === null) turn?.frame();
          if (sentAudio) return;
          sentAudio = true;
          clearCaptureTimer();
          if (!playing) host.onUpdate({ phase: "listening", caption: "" });
        }),
        audio.addListener("onPlaybackDrained", () => {
          // A reconnect cue leaves the phase as it was.
          if (playing) finishPlayback();
        }),
        audio.addListener("onFailed", () => {
          teardown({ error: t`The call ended because its sound was interrupted.` });
        }),
      ];
      if (audio.reportsGaps) {
        audioSubs.push(
          audio.addListener("onPlaybackGap", ({ ms, lateMs }) => {
            // A reconnect cue ends a silence too.
            if (playing) link?.send({ type: "gap", ms, lateMs });
          }),
        );
      }
      if (audio.supportsTurnTiming) {
        audioSubs.push(
          audio.addListener("onPlaybackStarted", () => {
            if (playing && provider) {
              timing?.mark("playbackStartMs");
              turn?.started(provider);
            }
          }),
        );
      }
      if (provider === undefined) {
        audio.setMuted(true);
        nativeMuted = true;
      }
      timing?.mark("micStartMs");
      await audio.start(VOICE_LIVE_SAMPLE_RATE);
      if (closed) {
        await bestEffort("live-voice.stop-late-audio", audio.stop());
        return;
      }
      timing?.mark("micReadyMs");
      audioStarted = true;
      startRinging();
      activate();
    } catch {
      teardown({ error: t`Could not start live voice audio.` });
      return;
    }
  };

  const boot = async () => {
    // Only reconnect cues use this preference. Never hold up capture for secure storage.
    void bestEffort("live-voice.load-call-sounds", deps.callSoundsEnabled()).then((sounds) => {
      callSounds = sounds ?? true;
    });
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
    const headers: Record<string, string> = {
      ...serverHeaders(host.requestContext.apiBase),
      origin: "rakazo://",
      ...host.requestContext.headers,
    };

    const onMessage = (msg: LiveVoiceLinkMessage) => {
      if (closed) return;
      switch (msg.type) {
        case "ready":
          timing?.mark("readyMs");
          if (provider !== undefined) return;
          provider = msg.provider ?? "";
          stopRinging();
          if (starting) activate();
          else starting = startNativeAudio();
          return;
        case "audio":
          timing?.mark("firstAudioReceivedMs");
          if (!audioStarted || !audio) return;
          if (!playing) {
            turn?.received();
            clearCaptureTimer();
          }
          playing = true;
          if (audio.supportsPauses && msg.pauseMs !== undefined) {
            audio.play(msg.payload, msg.pauseMs);
          } else audio.play(msg.payload);
          if (host.isActive()) host.onUpdate({ phase: "speaking" });
          return;
        case "speech_started":
          turn?.reset();
          audio?.flush();
          finishPlayback();
          return;
        case "caption":
          if (host.isActive())
            host.onUpdate(
              msg.speaker === "user" ? { heard: msg.text, caption: "" } : { caption: msg.text },
            );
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
        case "time_limit":
          if (host.isActive()) host.onUpdate({ endsAt: msg.endsAt });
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
      timing?.mark("connectMs");
      link = new LiveVoiceLink({
        onAudioSent: () => timing?.mark("firstUploadMs"),
        open: (resume) =>
          createWebSocket(
            liveVoiceWsUrl({
              apiBase: host.requestContext.apiBase,
              botId: host.botId,
              callId: host.callId,
              spaceId,
              language: host.language,
              resume,
              // Only the iOS module reports gaps.
              player: audio?.reportsGaps ? "ios" : undefined,
            }),
            headers,
          ),
        onAway: () => {
          turn?.reset();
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
            error:
              audioStarted && provider !== undefined
                ? t`The connection to the call was lost`
                : t`Could not start the call`,
          });
        },
        onMessage,
      });
      // Incoming calls wait for the system audio handoff. Outgoing calls can
      // warm up muted while the provider connects, after consent and permission.
      if (deps.warmMicrophone && !host.audioReady && !starting) starting = startNativeAudio();
    } catch {
      teardown({ error: t`Could not start the call` });
    }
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
