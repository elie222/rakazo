import { randomUUID } from "node:crypto";
import type {
  AdapterContext,
  RealtimeVoiceSession,
  RealtimeVoiceSessionRequest,
} from "@rakazo/adapter-kit";
import { VoiceAccountError } from "@rakazo/adapter-kit";
import { ClientError, deadlineSignal, retry } from "@rakazo/core";
import { bestEffort, getLogger } from "@rakazo/logging";
import {
  CODEX_RESIDENCY_HEADER,
  codexComputeResidency,
  oauthCredentialAccountId,
} from "../../../runtime/pi/models/model-auth-resolution.js";
import { chatGptVoiceId } from "../../../voice/openai-voices.js";
import type { RealtimeSocketHandle } from "../../../voice/realtime-ws.js";
import { openRealtimeSocket } from "../../../voice/realtime-ws.js";
import { VoiceProviderUnavailableError } from "../../../voice/voice-http.js";
import { LiveConversation, textPieces } from "./live-conversation.js";
import { openWebRtcAudio } from "./webrtc-audio.js";

/** The saved choice on the OpenAI voice provider: GPT Live on the account's ChatGPT sign-in. */
export const CHATGPT_LIVE_CHOICE = "gpt-live-chatgpt";
const CHATGPT_LIVE_DEFAULT_MODEL = "gpt-live-1.2-codex";
export const CHATGPT_LIVE_MODELS = [
  { id: CHATGPT_LIVE_DEFAULT_MODEL, label: "GPT Live 1.2" },
  { id: "gpt-live-1.1-codex", label: "GPT Live 1.1" },
];
const CALL_URL =
  "https://chatgpt.com/backend-api/codex/realtime/calls?intent=quicksilver&architecture=avas";
const SESSION_URL = "wss://api.openai.com/v1/live/";
const CALL_TIMEOUT_MS = 15_000;
/** The service now and then fails a call at once and takes the next one. */
const QUICK_FAILURE_MS = 5_000;

interface LiveServerEvent {
  type?: string;
  /** Milliseconds on the session's clock. */
  start_ms?: number;
  item?: { id?: string; text?: string };
  turn?: { role?: string };
  delegation_item_id?: string;
  reason?: string;
  error?: { type?: string; code?: string };
}

const signInRefused = () =>
  new VoiceAccountError(
    undefined,
    "ChatGPT didn't accept the sign-in. Sign in with ChatGPT again in Models settings.",
  );

function callRefusal(status: number): Error {
  if (status === 401) return signInRefused();
  if (status === 429) {
    return new VoiceAccountError(
      undefined,
      "Your ChatGPT plan has no voice time left for now. Try again later, or choose another call model in Voice settings.",
    );
  }
  if (status >= 500) return new VoiceProviderUnavailableError();
  return new VoiceAccountError(
    undefined,
    "ChatGPT refused the call. Your plan may not include GPT Live, or its voice time is used up. Choose another call model in Voice settings.",
  );
}

/** Trying again does not help a network that blocks the audio. */
class AudioConnectionLostError extends VoiceProviderUnavailableError {}

/** Tests point these at a local server. */
interface ChatGptLiveOptions {
  callUrl?: string;
  sessionUrl?: string;
  openAudio?: typeof openWebRtcAudio;
}

/**
 * Opens a GPT Live session on a ChatGPT sign-in, the way OpenAI's own apps do. OpenAI does not
 * document this route. Audio travels over WebRTC, which this server holds so that callers need
 * nothing new; a WebSocket beside it carries the words and the delegations.
 */
export async function openChatGptLiveSession(
  request: RealtimeVoiceSessionRequest,
  context: AdapterContext,
  options: ChatGptLiveOptions = {},
): Promise<RealtimeVoiceSession> {
  const startedAt = Date.now();
  return retry(() => openSession(request, context, options), {
    attempts: 2,
    delayMs: 0,
    signal: request.signal ?? context.signal,
    retryable: (error) =>
      error instanceof VoiceProviderUnavailableError &&
      !(error instanceof AudioConnectionLostError) &&
      Date.now() - startedAt < QUICK_FAILURE_MS,
    onRetry: () => getLogger().warn("ChatGPT live call failed to start, trying once more"),
  });
}

async function openSession(
  request: RealtimeVoiceSessionRequest,
  context: AdapterContext,
  options: ChatGptLiveOptions,
): Promise<RealtimeVoiceSession> {
  const { delegation, onEvent } = request;
  if (!delegation || request.audioFormat !== "pcm16_24k") {
    throw new ClientError("BAD_REQUEST", "GPT Live is only available for calls in the app.");
  }
  const accountId = oauthCredentialAccountId({
    type: "oauth",
    access: request.apiKey,
    refresh: "",
    expires: 0,
  });
  if (!accountId) throw signInRefused();
  const residency = codexComputeResidency(request.apiKey);
  const headers = {
    authorization: `Bearer ${request.apiKey}`,
    "chatgpt-account-id": accountId,
    "openai-alpha": "quicksilver=v2",
    originator: "rakazo",
    "user-agent": "rakazo",
    "session-id": randomUUID(),
    "thread-id": randomUUID(),
    "x-session-id": randomUUID(),
    ...(residency ? { [CODEX_RESIDENCY_HEADER]: residency } : {}),
  };

  const log = getLogger();
  let socket: RealtimeSocketHandle | undefined;
  /** What the model is to know and not to talk about. */
  const giveBackground = (text: string) => {
    for (const piece of textPieces(text)) {
      socket?.send({
        type: "session.context.append",
        channel: "commentary",
        content: [{ type: "input_text", text: piece }],
      });
    }
  };
  const conversation = new LiveConversation(onEvent, {
    partyTurnsEnd: true,
    onCaption: request.onCaption,
    onFirstWords: () => giveBackground(request.initialHistory ?? ""),
  });
  let audioReady = false;
  let sessionReady = false;
  const openWhenReady = () => {
    if (audioReady && sessionReady) socket?.markOpened();
  };
  let lost: Error | undefined;
  /** Texts sent for a delegation that the model has yet to read; true marks a spoken result. */
  const unread: { callId: string; result: boolean }[] = [];

  const audio = await (options.openAudio ?? openWebRtcAudio)({
    onAudio: (pcm) => conversation.play(pcm),
    onConnected: () => {
      audioReady = true;
      openWhenReady();
    },
    onLost: () => {
      lost = new AudioConnectionLostError(
        "This server couldn't keep an audio connection to ChatGPT. Its network may block outgoing UDP traffic.",
      );
      socket?.failBeforeOpen(lost);
      void socket?.close();
    },
  });

  const onServerEvent = (event: LiveServerEvent, handle: RealtimeSocketHandle) => {
    switch (event.type) {
      case "session.started":
        // Taken for what it knows about this call; in the instructions it is not.
        giveBackground(delegation.context ?? "");
        sessionReady = true;
        openWhenReady();
        return;
      case "input_transcript.added":
        conversation.heard(event.item?.text, event.start_ms);
        return;
      case "output_transcript.added":
        conversation.said(event.item?.text, event.start_ms);
        return;
      case "turn.done":
        if (event.turn?.role === "user") conversation.partyTurnEnded();
        return;
      case "delegation.created":
        conversation.delegated(event.item?.id);
        return;
      case "delegation.context.appended": {
        const index = unread.findIndex(({ callId }) => callId === event.delegation_item_id);
        const [read] = index < 0 ? [] : unread.splice(index, 1);
        if (read?.result) conversation.readResult(event.start_ms);
        return;
      }
      case "session.closed":
        log.info("ChatGPT live session closed", { reason: event.reason });
        conversation.serviceClosed(event.reason);
        void handle.close();
        return;
      case "error":
        log.warn("ChatGPT live error", {
          errorType: event.error?.type,
          errorCode: event.error?.code,
        });
        return;
    }
  };

  try {
    const model =
      !request.model || request.model === CHATGPT_LIVE_CHOICE
        ? CHATGPT_LIVE_DEFAULT_MODEL
        : request.model;
    const signal = deadlineSignal(CALL_TIMEOUT_MS, request.signal ?? context.signal);
    const response = await fetch(options.callUrl ?? CALL_URL, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({
        sdp: audio.offer,
        session: {
          model,
          instructions: delegation.instructions,
          audio: { output: { voice: chatGptVoiceId(request.voiceId) } },
          delegation: { type: "client" },
        },
      }),
      redirect: "error",
      signal,
    }).catch((cause: unknown) => {
      throw new VoiceProviderUnavailableError(undefined, { cause });
    });
    if (!response.ok) {
      await bestEffort("cancel ChatGPT live refusal", response.body?.cancel());
      log.warn("ChatGPT refused a live call", { status: response.status });
      throw callRefusal(response.status);
    }
    const callId = response.headers.get("location")?.match(/\/(rtc_[\w-]+)(?:[/?]|$)/)?.[1];
    if (!callId) throw new VoiceProviderUnavailableError();
    await audio.accept(await response.text());

    return await openRealtimeSocket<RealtimeVoiceSession>(
      {
        providerName: "ChatGPT",
        url: new URL(callId, options.sessionUrl ?? SESSION_URL),
        headers,
        signal: request.signal,
        onOpen: (handle) => {
          socket = handle;
          if (lost) handle.failBeforeOpen(lost);
        },
        onMessage: (raw, handle) => {
          let event: LiveServerEvent;
          try {
            event = JSON.parse(raw) as LiveServerEvent;
          } catch {
            log.warn("ChatGPT live sent an unreadable event");
            return;
          }
          onServerEvent(event, handle);
        },
        onClose: (closedOnPurpose, error) => {
          void bestEffort("close ChatGPT live audio", audio.close());
          conversation.ended(lost ? lost.message : closedOnPurpose ? undefined : error);
        },
      },
      context,
      (handle) => {
        const append = (type: string, text: string, fields: Record<string, unknown>) =>
          handle.send({ type, ...fields, content: [{ type: "input_text", text }] });
        return {
          delegates: true,
          appendAudio: (payload) => {
            const pcm = Buffer.from(payload, "base64");
            conversation.callerAudio(pcm);
            audio.send(pcm);
            return true;
          },
          instruct: (text) => {
            for (const piece of textPieces(text)) {
              append("session.context.append", piece, { channel: "speakable" });
            }
          },
          toolResult: (id, output, respond) => {
            textPieces(output).forEach((piece, index) => {
              unread.push({ callId: id, result: respond && index === 0 });
              append("delegation.context.append", piece, {
                delegation_item_id: id,
                channel: respond ? "speakable" : "commentary",
              });
            });
          },
          close: () =>
            conversation.close({
              finish: () => handle.send({ type: "session.close" }),
              drop: () => handle.close(),
            }),
        };
      },
    );
  } catch (error) {
    await bestEffort("close ChatGPT live audio", audio.close());
    throw error;
  }
}
