import type {
  AdapterContext,
  RealtimeVoiceSession,
  RealtimeVoiceSessionRequest,
} from "@rakazo/adapter-kit";
import { VoiceAccountError } from "@rakazo/adapter-kit";
import { ClientError, newClientId } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import {
  OPENAI_LIVE_1_1_VOICES,
  OPENAI_LIVE_VOICES,
  openAIVoice,
} from "../../../voice/openai-voices.js";
import type { RealtimeSocketHandle } from "../../../voice/realtime-ws.js";
import {
  openAiErrorStatus,
  openRealtimeSocket,
  realtimeAudioFormatSpec,
} from "../../../voice/realtime-ws.js";
import { voiceAccountIssue } from "../../../voice/voice-http.js";
import { CHATGPT_LIVE_CHOICE } from "./chatgpt-live.js";
import { LiveConversation, textPieces } from "./live-conversation.js";

/** By saved choice. `gpt-live` is the newest version, so it moves on when OpenAI releases one. */
export const OPENAI_LIVE_MODELS = [
  { id: "gpt-live", label: "GPT Live 1.2", model: "gpt-live-1.2", voices: OPENAI_LIVE_VOICES },
  {
    id: "gpt-live-1.1",
    label: "GPT Live 1.1",
    model: "gpt-live-1.1",
    voices: OPENAI_LIVE_1_1_VOICES,
  },
];
type OpenAILiveModel = (typeof OPENAI_LIVE_MODELS)[number];

export function openAILiveModel(choice: string | undefined): OpenAILiveModel | undefined {
  const known = OPENAI_LIVE_MODELS.find(({ id }) => id === choice);
  if (known) return known;
  if (choice && choice !== CHATGPT_LIVE_CHOICE && choice.startsWith("gpt-live")) {
    return { id: choice, label: choice, model: choice, voices: OPENAI_LIVE_VOICES };
  }
  return undefined;
}
const LIVE_URL = "wss://api.openai.com/v1/live/sessions";

const SILENCE = Buffer.alloc(4_800).toString("base64");
const SILENCE_AFTER_MS = 200;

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

function startRefusal(error: LiveServerEvent["error"], label: string): string | Error {
  const { code } = error ?? {};
  if (code === "invalid_model" || code === "model_not_found") {
    return new VoiceAccountError(
      undefined,
      `This OpenAI account has no access to ${label}. Choose another call model in Voice settings, or use another key.`,
    );
  }
  const issue = voiceAccountIssue(429, { error });
  if (issue) return new VoiceAccountError(issue, "OpenAI refused the call.");
  return "The voice service refused the call.";
}

/**
 * Opens a GPT Live session (PCM16 24 kHz, in-app calls). The model holds the conversation and
 * hands everything else over with `delegation` events; it takes no function tools.
 */
export function openOpenAILiveSession(
  { label, model, voices }: OpenAILiveModel,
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
  let socket: RealtimeSocketHandle | undefined;
  const conversation = new LiveConversation(onEvent, {
    onCaption: request.onCaption,
    onFirstWords: () => {
      for (const content of textPieces(request.initialHistory ?? "")) {
        socket?.send({ type: "session.thinking.append", delegation_id: null, content });
      }
    },
  });

  let started = false;
  let silenceTimer: ReturnType<typeof setInterval> | undefined;
  let lastInputAt = 0;
  /** Results the model has yet to read, by the event that carried them. */
  const spokenResults = new Set<string>();

  const onServerEvent = (event: LiveServerEvent, handle: RealtimeSocketHandle) => {
    switch (event.type) {
      case "session.started":
        started = true;
        socket = handle;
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
        if (event.delta) conversation.play(Buffer.from(event.delta, "base64"));
        return;
      case "session.input_transcript.delta":
        conversation.heard(event.delta, event.start_ms);
        return;
      case "session.output_transcript.delta":
        conversation.said(event.delta, event.start_ms);
        return;
      case "session.delegation.created":
        conversation.delegated(event.delegation?.id);
        return;
      case "session.commentary.appended":
        if (event.client_event_id && spokenResults.delete(event.client_event_id)) {
          conversation.readResult(event.start_ms);
        }
        return;
      case "session.closed":
        conversation.serviceClosed(event.reason);
        void handle.close();
        return;
      case "error":
        log.warn("OpenAI live error", {
          errorType: event.error?.type,
          errorCode: event.error?.code,
        });
        if (!started) {
          handle.failBeforeOpen(startRefusal(event.error, label), openAiErrorStatus(event.error));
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
            model,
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
              output: { voice: openAIVoice(request.voiceId, voices) },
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
        clearInterval(silenceTimer);
        conversation.ended(closedOnPurpose ? undefined : error);
      },
    },
    context,
    (handle) => ({
      delegates: true,
      appendAudio: (audio) => {
        lastInputAt = Date.now();
        conversation.callerAudio(Buffer.from(audio, "base64"));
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
        clearInterval(silenceTimer);
        return conversation.close({
          finish: () => handle.send({ type: "session.close" }),
          drop: () => handle.close(),
        });
      },
    }),
  );
}
