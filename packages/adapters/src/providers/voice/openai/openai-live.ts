import type {
  AdapterContext,
  RealtimeVoiceSession,
  RealtimeVoiceSessionRequest,
} from "@rakazo/adapter-kit";
import { VoiceAccountError } from "@rakazo/adapter-kit";
import { ClientError, newClientId } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { OPENAI_LIVE_VOICES, openAIVoice } from "../../../voice/openai-voices.js";
import type { RealtimeSocketHandle } from "../../../voice/realtime-ws.js";
import {
  openAiErrorStatus,
  openRealtimeSocket,
  realtimeAudioFormatSpec,
} from "../../../voice/realtime-ws.js";
import { voiceAccountIssue } from "../../../voice/voice-http.js";
import { hasWords, LiveTranscript } from "./live-transcript.js";

/** The saved choice, which stays the same when the model version moves on. */
export const OPENAI_LIVE_CHOICE = "gpt-live";
export const OPENAI_LIVE_MODEL = "gpt-live-1.1";
const LIVE_URL = "wss://api.openai.com/v1/live/sessions";

const BYTES_PER_100_MS = 4_800;
const SILENCE = Buffer.alloc(BYTES_PER_100_MS).toString("base64");
const SILENCE_AFTER_MS = 200;
/** RMS of a PCM16 chunk above which the model is speaking; its stream never pauses. */
const LOUD = 250;
/** Keeps the pauses inside a sentence. */
const HANGOVER_MS = 400;
/** The caller's last words can be transcribed just after the delegation they caused. */
const LATE_WORDS_MS = 250;
const MISSING_WORDS_MS = 1_000;
const CLOSE_GRACE_MS = 3_000;

interface LiveServerEvent {
  type?: string;
  delta?: string;
  /** Milliseconds on the session's clock. */
  start_ms?: number;
  reason?: string;
  client_event_id?: string;
  delegation?: { id?: string };
  error?: { type?: string; code?: string; message?: string };
}

function isLoud(pcm: Buffer): boolean {
  const samples = pcm.length >> 1;
  if (!samples) return false;
  let sum = 0;
  for (let i = 0; i < samples; i++) sum += pcm.readInt16LE(i * 2) ** 2;
  return Math.sqrt(sum / samples) > LOUD;
}

function startRefusal(error: LiveServerEvent["error"]): string | Error {
  const { code } = error ?? {};
  if (code === "invalid_model" || code === "model_not_found") {
    return new VoiceAccountError(
      undefined,
      "This OpenAI account has no access to GPT Live. Choose GPT Realtime in Voice settings, or use another key.",
    );
  }
  const issue = voiceAccountIssue(429, { error });
  if (issue) return new VoiceAccountError(issue, "OpenAI refused the call.");
  return "The voice service refused the call.";
}

/** Why the service ended a session nobody here closed. */
function endReason(reason: string | undefined): string {
  if (reason === "expired") return "The call reached the longest time the voice service allows.";
  if (reason === "content") return "The voice service ended the call because of its content rules.";
  return "The voice service ended the call.";
}

/**
 * Opens a GPT Live session (PCM16 24 kHz, in-app calls). The model holds the conversation and
 * hands everything else over with `delegation` events; it takes no function tools.
 */
export function openOpenAILiveSession(
  request: RealtimeVoiceSessionRequest,
  context: AdapterContext,
  /** Tests point this at a local server. */
  options: { url?: string } = {},
): Promise<RealtimeVoiceSession> {
  const { delegation, onEvent } = request;
  if (!delegation || request.audioFormat !== "pcm16_24k") {
    return Promise.reject(
      new ClientError("BAD_REQUEST", "GPT Live is only available for calls in the app."),
    );
  }
  const log = getLogger();
  const transcript = new LiveTranscript((speaker, text, relayed) =>
    onEvent({ type: "transcript", speaker, text, ...(relayed ? { relayed } : {}) }),
  );

  let started = false;
  let closing: Promise<void> | undefined;
  let endedBecause: string | undefined;
  let silenceTimer: ReturnType<typeof setInterval> | undefined;
  let lastInputAt = 0;
  let lastLoudAt = Number.NEGATIVE_INFINITY;
  let heldQuiet: string | undefined;
  let confirmClosed!: () => void;
  const sessionClosed = new Promise<void>((resolve) => {
    confirmClosed = resolve;
  });
  /** Delegations waiting for the words that caused them to finish arriving. */
  let waiting: { callId: string; timer: ReturnType<typeof setTimeout> }[] = [];
  let lastWordAt = Number.NEGATIVE_INFINITY;
  let wordsSinceDelegation = false;
  /** Results the model has yet to read, by the event that carried them. */
  const spokenResults = new Set<string>();

  const releaseDelegations = () => {
    const ready = waiting;
    waiting = [];
    transcript.finish("party");
    wordsSinceDelegation = false;
    for (const { callId, timer } of ready) {
      clearTimeout(timer);
      onEvent({ type: "delegation", callId });
    }
  };
  const waitForWords = (callId: string) => {
    const settled = lastWordAt + LATE_WORDS_MS - Date.now();
    const delay = wordsSinceDelegation ? Math.max(0, settled) : MISSING_WORDS_MS;
    waiting.push({ callId, timer: setTimeout(releaseDelegations, delay) });
  };
  const hearWords = (delta: string, at: number) => {
    transcript.add("party", delta, at);
    if (hasWords(delta)) onEvent({ type: "party_speaking" });
    lastWordAt = Date.now();
    wordsSinceDelegation = true;
    for (const entry of waiting) {
      clearTimeout(entry.timer);
      entry.timer = setTimeout(releaseDelegations, LATE_WORDS_MS);
    }
  };

  const play = (payload: string) => {
    const now = Date.now();
    if (isLoud(Buffer.from(payload, "base64"))) {
      // The chunk before the first loud one holds the soft start of the word.
      if (heldQuiet) onEvent({ type: "audio", payload: heldQuiet });
      lastLoudAt = now;
      transcript.agentAudible();
    } else if (now - lastLoudAt > HANGOVER_MS) {
      heldQuiet = payload;
      return;
    }
    heldQuiet = undefined;
    onEvent({ type: "audio", payload });
  };

  const stop = () => {
    clearInterval(silenceTimer);
    for (const { timer } of waiting) clearTimeout(timer);
    waiting = [];
    transcript.finishAll();
  };

  const onServerEvent = (event: LiveServerEvent, handle: RealtimeSocketHandle) => {
    switch (event.type) {
      case "session.started":
        started = true;
        // The model expects a microphone that never pauses; a muted or stalled client sends nothing.
        silenceTimer = setInterval(() => {
          if (Date.now() - lastInputAt < SILENCE_AFTER_MS) return;
          handle.send(
            { type: "session.input_audio.append", audio: SILENCE },
            { dropIfBackedUp: true },
          );
        }, 100);
        handle.markOpened();
        return;
      case "session.output_audio.delta":
        if (event.delta && !closing) play(event.delta);
        return;
      case "session.input_transcript.delta":
        if (event.delta && !closing) hearWords(event.delta, event.start_ms ?? 0);
        return;
      case "session.output_transcript.delta":
        if (event.delta && !closing) transcript.add("agent", event.delta, event.start_ms ?? 0);
        return;
      case "session.delegation.created":
        if (event.delegation?.id && !closing) waitForWords(event.delegation.id);
        return;
      case "session.commentary.appended":
        if (event.client_event_id && spokenResults.delete(event.client_event_id)) {
          transcript.relayFrom(event.start_ms ?? Number.POSITIVE_INFINITY);
        }
        return;
      case "session.closed":
        if (!closing) endedBecause = endReason(event.reason);
        confirmClosed();
        void handle.close();
        return;
      case "error":
        log.warn("OpenAI live error", {
          errorType: event.error?.type,
          errorCode: event.error?.code,
        });
        if (!started) {
          handle.failBeforeOpen(startRefusal(event.error), openAiErrorStatus(event.error));
        }
        return;
    }
  };

  return openRealtimeSocket<RealtimeVoiceSession>(
    {
      providerName: "OpenAI",
      url: new URL(options.url ?? LIVE_URL),
      headers: { authorization: `Bearer ${request.apiKey}` },
      signal: request.signal,
      onOpen: (handle) =>
        handle.send({
          type: "session.start",
          session: {
            model: OPENAI_LIVE_MODEL,
            instructions: delegation.instructions,
            ...(delegation.context
              ? {
                  input: [
                    {
                      type: "message",
                      role: "developer",
                      content: [{ type: "input_text", text: delegation.context }],
                    },
                  ],
                }
              : {}),
            audio: {
              format: realtimeAudioFormatSpec(request.audioFormat),
              output: { voice: openAIVoice(request.voiceId, OPENAI_LIVE_VOICES) },
            },
            delegation: { type: "client", acknowledgement_delay_ms: 800 },
          },
        }),
      onMessage: (raw, handle) => {
        let event: LiveServerEvent;
        try {
          event = JSON.parse(raw) as LiveServerEvent;
        } catch {
          log.warn("OpenAI live sent an unreadable event");
          return;
        }
        onServerEvent(event, handle);
      },
      onClose: (closedOnPurpose, error) => {
        confirmClosed();
        stop();
        const reason = endedBecause ?? (closedOnPurpose ? undefined : error);
        onEvent(reason ? { type: "closed", error: reason } : { type: "closed" });
      },
    },
    context,
    (handle) => ({
      delegates: true,
      appendAudio: (audio) => {
        lastInputAt = Date.now();
        return handle.send({ type: "session.input_audio.append", audio }, { dropIfBackedUp: true });
      },
      instruct: (text) =>
        handle.send({ type: "session.instructions.append", delegation_id: null, content: text }),
      toolResult: (callId, output, respond) => {
        const eventId = newClientId();
        if (respond) spokenResults.add(eventId);
        handle.send({
          type: respond ? "session.commentary.append" : "session.thinking.append",
          event_id: eventId,
          delegation_id: callId,
          content: output,
        });
      },
      close: () => {
        closing ??= (async () => {
          stop();
          handle.send({ type: "session.close" });
          const timer = setTimeout(confirmClosed, CLOSE_GRACE_MS);
          await sessionClosed;
          clearTimeout(timer);
          await handle.close();
        })();
        return closing;
      },
    }),
  );
}
