import { once } from "node:events";
import type { LookupFunction } from "node:net";
import type {
  AdapterContext,
  RealtimeAudioFormat,
  RealtimeVoiceEvent,
  RealtimeVoiceSession,
  RealtimeVoiceSessionRequest,
} from "@rakazo/adapter-kit";
import { newClientId, settleWithTimeout } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import WebSocket from "ws";
import { VoiceProviderUnavailableError, voiceRequestError } from "./voice-http.js";

const OPEN_TIMEOUT_MS = 15_000;
const CLOSE_TIMEOUT_MS = 5_000;
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
/**
 * Drop audio writes beyond this to bound memory/CPU. It holds the half minute that a caller who
 * lost their connection can send at once.
 */
const MAX_BUFFERED_BYTES = 3 * 1024 * 1024;
/** An image of the screen is out of date sooner, so it waits behind less. */
const MAX_BUFFERED_IMAGE_BYTES = 1024 * 1024;

export interface RealtimeSocketHandle {
  /** Sends a JSON frame; drops `dropIfBackedUp` frames when outbound backpressure is high. */
  send(payload: Record<string, unknown>, options?: { dropIfBackedUp?: boolean | "image" }): boolean;
  finishInput(payload: Record<string, unknown>): Promise<void>;
  markOpened(): void;
  /** An `Error` reaches the caller as it is; a string stays in the cause, and `status` picks the error. */
  failBeforeOpen(reason: string | Error, status?: number): void;
  close(): Promise<void>;
}

interface RealtimeSocketConfig {
  providerName: string;
  url: URL;
  lookup?: LookupFunction;
  headers: Record<string, string>;
  signal?: AbortSignal;
  /** Some realtime APIs (e.g. Google Gemini Live) deliver UTF-8 JSON payloads in binary frames. */
  acceptBinaryJson?: boolean;
  onOpen(handle: RealtimeSocketHandle): void;
  onMessage(raw: string, handle: RealtimeSocketHandle): void;
  onClose(closedOnPurpose: boolean, lastError: string | undefined): void;
}

function rawDataToUtf8(data: WebSocket.RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
}

/**
 * Shared WebSocket lifecycle for realtime voice adapters (OpenAI, xAI, Google Gemini):
 * handshake timeout, abort handling, outbound backpressure cap, and graceful close.
 */
export function openRealtimeSocket<T>(
  config: RealtimeSocketConfig,
  context: AdapterContext,
  createSession: (handle: RealtimeSocketHandle) => T,
): Promise<T> {
  const log = getLogger();
  const signals = [config.signal, context.signal].filter((s): s is AbortSignal => !!s);
  if (signals.some((s) => s.aborted)) {
    return Promise.reject(new VoiceProviderUnavailableError("The call was cancelled."));
  }

  const ws = new WebSocket(config.url, {
    headers: config.headers,
    lookup: config.lookup,
    maxPayload: MAX_MESSAGE_BYTES,
    handshakeTimeout: OPEN_TIMEOUT_MS,
    followRedirects: false,
    perMessageDeflate: false,
  });
  let opened = false;
  let closedOnPurpose = false;
  let closeReported = false;
  let lastError: string | undefined;

  const onAbort = () => {
    closedOnPurpose = true;
    ws.close(1000);
  };
  for (const signal of signals) signal.addEventListener("abort", onAbort, { once: true });

  return new Promise<T>((resolve, reject) => {
    const openTimer = setTimeout(() => {
      lastError = "The voice service did not start the call in time.";
      ws.terminate();
    }, OPEN_TIMEOUT_MS);

    let setupError: Error | undefined;
    let session: T;
    const handle: RealtimeSocketHandle = {
      send: (payload, options) => {
        if (ws.readyState !== WebSocket.OPEN) return false;
        const drop = options?.dropIfBackedUp;
        const limit = drop === "image" ? MAX_BUFFERED_IMAGE_BYTES : MAX_BUFFERED_BYTES;
        if (drop && ws.bufferedAmount > limit) return false;
        ws.send(JSON.stringify(payload));
        return true;
      },
      finishInput: async (payload) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        handle.send(payload);
        // Multiple turns may still be transcribing. No single transcript acknowledges them all.
        await settleWithTimeout(once(ws, "close"), 1_500);
      },
      markOpened: () => {
        if (!opened && !setupError) {
          opened = true;
          clearTimeout(openTimer);
          resolve(session);
        }
      },
      failBeforeOpen: (reason, status) => {
        if (!opened) {
          setupError ??=
            reason instanceof Error
              ? reason
              : status && status >= 400 && status < 500
                ? voiceRequestError(status, config.providerName, "starting a call", null)
                : new VoiceProviderUnavailableError(undefined, { cause: new Error(reason) });
          ws.close(1000);
        }
      },
      close: async () => {
        closedOnPurpose = true;
        if (ws.readyState === WebSocket.CLOSED) return;
        const closed = new Promise<void>((res) => ws.once("close", () => res()));
        ws.close(1000);
        const timer = setTimeout(() => ws.terminate(), CLOSE_TIMEOUT_MS);
        await closed;
        clearTimeout(timer);
      },
    };
    session = createSession(handle);

    ws.on("unexpected-response", (req, res) => {
      lastError = `handshake ${res.statusCode ?? 0}`;
      log.warn(`${config.providerName} refused a realtime socket`, { status: res.statusCode });
      clearTimeout(openTimer);
      reject(voiceRequestError(res.statusCode ?? 0, config.providerName, "starting a call", null));
      res.resume();
      req.destroy();
    });

    ws.on("open", () => config.onOpen(handle));

    ws.on("message", (data, isBinary) => {
      if (setupError || (isBinary && !config.acceptBinaryJson)) return;
      config.onMessage(rawDataToUtf8(data), handle);
    });

    ws.on("error", (error) => {
      log.warn(`${config.providerName} realtime socket error`, { error });
      lastError ??= error.message;
    });

    ws.on("close", (code) => {
      clearTimeout(openTimer);
      for (const signal of signals) signal.removeEventListener("abort", onAbort);
      if (!opened) {
        reject(
          setupError ??
            new VoiceProviderUnavailableError(undefined, {
              cause: new Error(lastError ?? `closed ${code}`),
            }),
        );
        return;
      }
      if (closeReported) return;
      closeReported = true;
      config.onClose(closedOnPurpose, lastError ?? `The voice service hung up (${code}).`);
    });
  });
}

type ResponseItem = {
  type?: string;
  status?: string;
  call_id?: string;
  name?: string;
  arguments?: string;
};
interface ServerEvent {
  item?: ResponseItem;
  usage?: unknown;
  response_id?: string;
  item_id?: string;
  audio_start_ms?: number;
  type?: string;
  delta?: string;
  transcript?: string;
  error?: { type?: string; code?: string; message?: string };
  response?: {
    usage?: unknown;
    id?: string;
    status?: string;
    output?: ResponseItem[];
  };
}

/** The HTTP status OpenAI would answer a refused start with, as its sessions only send a code. */
export function openAiErrorStatus(error: ServerEvent["error"]): number | undefined {
  if (error?.code === "rate_limit_exceeded") return 429;
  if (error?.code === "invalid_api_key") return 401;
  if (error?.code === "insufficient_quota") return 402;
  return error?.type === "invalid_request_error" ? 400 : undefined;
}

interface OpenAiStyleRealtimeConfig {
  screen?: boolean;
  windowImages?: boolean;
  waitForView?: boolean;
  providerName: string;
  url: URL;
  lookup?: LookupFunction;
  headers?: Record<string, string>;
  apiKey: string;
  meter?: {
    record(type: string | undefined, usage: unknown, eventTargetId?: string): void;
    read: NonNullable<RealtimeVoiceSession["liveUsage"]>;
  };
  sessionUpdate: Record<string, unknown>;
  onEvent: (event: RealtimeVoiceEvent) => void;
  onCaption?: RealtimeVoiceSessionRequest["onCaption"];
  signal?: AbortSignal;
}

/** Wire format descriptor for OpenAI/xAI Realtime `session.update` audio blocks. */
export function realtimeAudioFormatSpec(
  format: RealtimeAudioFormat = "pcmu_8k",
): { type: "audio/pcmu" } | { type: "audio/pcm"; rate: 24000 } {
  return format === "pcm16_24k" ? { type: "audio/pcm", rate: 24000 } : { type: "audio/pcmu" };
}

/**
 * Opens an OpenAI-protocol realtime WebSocket session (used by OpenAI and xAI).
 * Resolves once the server acknowledges `session.update` with `session.updated`.
 */
export function openOpenAiStyleRealtimeSession(
  config: OpenAiStyleRealtimeConfig,
  context: AdapterContext,
): Promise<RealtimeVoiceSession> {
  const log = getLogger();
  const emit = (event: RealtimeVoiceEvent) => config.onEvent(event);
  let speechItem: string | undefined;
  let inputCaption = "";
  let outputCaption = "";
  const pendingCalls = new Set<string>();
  const dispatched = new Set<string>();
  let needsResponse = false;
  function resetCalls() {
    pendingCalls.clear();
    dispatched.clear();
    needsResponse = false;
  }
  let responseId: string | undefined;
  let interrupted = false;
  let responseActive = false;
  let awaitingCreation = false;
  let cancelledCreations = 0;
  function createResponse(handle: RealtimeSocketHandle) {
    const sent = handle.send({ type: "response.create" });
    if (config.screen && sent) awaitingCreation = true;
    return sent;
  }
  // Speech and the desktop read overlap. Whichever finishes last starts the reply.
  let spoken: { id: string; committed: boolean; view: boolean } | undefined;
  function replyWhenReady(handle: RealtimeSocketHandle) {
    if (!spoken?.committed || !spoken.view) return;
    spoken = undefined;
    createResponse(handle);
  }
  let imageId: string | undefined;
  let viewId: string | undefined;
  const screenOutputs = new Set<string>();

  return openRealtimeSocket<RealtimeVoiceSession>(
    {
      providerName: config.providerName,
      url: config.url,
      lookup: config.lookup,
      headers: {
        ...config.headers,
        ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
      },
      signal: config.signal,
      onOpen: (handle) => {
        handle.send({ type: "session.update", session: config.sessionUpdate });
      },
      onMessage: (raw, handle) => {
        let event: ServerEvent;
        try {
          event = JSON.parse(raw) as ServerEvent;
        } catch {
          log.warn(`${config.providerName} realtime sent an unreadable event`);
          return;
        }
        config.meter?.record(
          event.type,
          event.type === "response.done" ? event.response?.usage : event.usage,
          event.type?.startsWith("response.")
            ? (event.response?.id ?? event.response_id)
            : event.item_id,
        );
        const item = typeof event.item_id === "string" ? { itemId: event.item_id } : {};
        if (config.screen && event.response_id && (interrupted || event.response_id !== responseId))
          return;
        switch (event.type) {
          case "session.updated":
            handle.markOpened();
            return;
          case "response.output_audio.delta":
          case "response.audio.delta":
            if (!interrupted && event.delta) emit({ type: "audio", payload: event.delta, ...item });
            return;
          case "response.created":
            // A cancelled creation can arrive after the caller has already sent a correction.
            if (cancelledCreations) {
              cancelledCreations--;
              return;
            }
            awaitingCreation = false;
            if (interrupted) {
              handle.send({ type: "response.cancel", response_id: event.response?.id });
              return;
            }
            outputCaption = "";
            responseActive = true;
            responseId = event.response?.id;
            return;
          case "input_audio_buffer.speech_started":
            interrupted = false;
            responseActive = false;
            responseId = undefined;
            resetCalls();
            inputCaption = "";
            outputCaption = "";
            speechItem = event.item_id;
            if (config.waitForView && speechItem)
              spoken = { id: speechItem, committed: false, view: false };
            emit({ type: "speech_started", ...item, audioStartMs: event.audio_start_ms });
            return;
          case "input_audio_buffer.committed":
            if (spoken && spoken.id === event.item_id) {
              spoken.committed = true;
              replyWhenReady(handle);
            }
            return;
          case "response.output_audio_transcript.delta":
          case "response.audio_transcript.delta":
            if (!interrupted && event.delta && config.onCaption) {
              outputCaption = (outputCaption + event.delta).slice(-4096);
              config.onCaption("agent", outputCaption);
            }
            return;
          case "response.output_audio_transcript.done":
          case "response.audio_transcript.done": {
            if (interrupted) return;
            outputCaption = "";
            const text = event.transcript?.trim();
            if (text) emit({ type: "transcript", speaker: "agent", text, ...item });
            return;
          }
          case "conversation.item.input_audio_transcription.delta":
            if (speechItem && event.item_id === speechItem && event.delta && config.onCaption) {
              inputCaption = (inputCaption + event.delta).slice(-4096);
              config.onCaption("party", inputCaption);
            }
            if (config.screen && speechItem && speechItem === event.item_id && event.delta)
              emit({ type: "speech_partial", delta: event.delta });
            return;
          case "conversation.item.input_audio_transcription.completed": {
            const currentFinal = config.screen && !!speechItem && speechItem === event.item_id;
            if (event.item_id === speechItem) speechItem = undefined;
            const text = event.transcript?.trim();
            if (text)
              emit({
                type: "transcript",
                speaker: "party",
                text,
                ...item,
                ...(currentFinal ? { currentFinal } : {}),
              });
            return;
          }
          // A completed tool item can precede the end of the audio response. Partial
          // arguments are never executable, and only the current response can act.
          case "response.output_item.done": {
            const call = event.item;
            if (
              !config.screen ||
              !responseActive ||
              !event.response_id ||
              interrupted ||
              call?.type !== "function_call" ||
              call.status !== "completed" ||
              call.name !== "screen" ||
              !call.call_id ||
              !call.arguments ||
              dispatched.has(call.call_id)
            )
              return;
            dispatched.add(call.call_id);
            pendingCalls.add(call.call_id);
            emit({
              type: "tool_call",
              currentResponse: true,
              callId: call.call_id,
              name: call.name,
              arguments: call.arguments,
            });
            return;
          }
          case "response.done": {
            if (
              config.screen &&
              (interrupted || !responseActive || responseId !== event.response?.id)
            )
              return;
            responseActive = false;
            responseId = undefined;
            if (
              event.response?.status === "cancelled" ||
              (config.screen && event.response?.status && event.response.status !== "completed")
            ) {
              resetCalls();
              return;
            }
            const calls = (event.response?.output ?? []).filter(
              (item) =>
                item.type === "function_call" &&
                item.call_id &&
                item.name &&
                !dispatched.has(item.call_id),
            );
            dispatched.clear();
            if (config.screen) for (const item of calls) pendingCalls.add(item.call_id!);
            for (const item of calls) {
              emit({
                type: "tool_call",
                ...(config.screen ? { currentResponse: true } : {}),
                callId: item.call_id!,
                name: item.name!,
                arguments: item.arguments ?? "{}",
              });
            }
            if (config.screen && !pendingCalls.size && needsResponse) {
              needsResponse = false;
              createResponse(handle);
            }
            return;
          }
          case "error": {
            const { type, code, message } = event.error ?? {};
            log.warn(`${config.providerName} realtime error`, { errorType: type, errorCode: code });
            if (config.screen && code === "conversation_already_has_active_response") {
              emit({
                type: "closed",
                error: "The voice service is still replying. Please reconnect.",
              });
              return;
            }
            handle.failBeforeOpen(
              message || code || "The voice service refused the call.",
              openAiErrorStatus(event.error),
            );
            return;
          }
        }
      },
      onClose: (closedOnPurpose, error) => {
        emit(closedOnPurpose ? { type: "closed" } : { type: "closed", error });
      },
    },
    context,
    (handle) => ({
      liveUsage: config.meter?.read,
      interrupt: config.screen
        ? () => {
            resetCalls();
            interrupted = true;
            spoken = undefined;
            speechItem = undefined;
            if (awaitingCreation) {
              cancelledCreations++;
              awaitingCreation = false;
              handle.send({ type: "response.cancel" });
            } else if (responseActive)
              handle.send({ type: "response.cancel", response_id: responseId });
            responseActive = false;
            responseId = undefined;
          }
        : undefined,
      appendAudio: (audio, boundedReplay) =>
        handle.send(
          { type: "input_audio_buffer.append", audio },
          { dropIfBackedUp: !boundedReplay },
        ),
      finishInput: () => handle.finishInput({ type: "input_audio_buffer.commit" }),
      appendImage: config.windowImages
        ? (jpeg) => {
            const nextId = newClientId().replaceAll("-", "");
            const image = { type: "input_image", image_url: `data:image/jpeg;base64,${jpeg}` };
            const sent = handle.send(
              {
                type: "conversation.item.create",
                item: { id: nextId, type: "message", role: "user", content: [image] },
              },
              { dropIfBackedUp: "image" },
            );
            if (!sent) return;
            if (imageId) handle.send({ type: "conversation.item.delete", item_id: imageId });
            imageId = nextId;
          }
        : undefined,
      appendText: (text, respond) => {
        if (respond) {
          interrupted = false;
          responseId = undefined;
          speechItem = undefined;
        }
        if (config.screen && !respond) {
          for (const id of screenOutputs)
            handle.send({ type: "conversation.item.delete", item_id: id });
          screenOutputs.clear();
          if (viewId) handle.send({ type: "conversation.item.delete", item_id: viewId });
          if (imageId) handle.send({ type: "conversation.item.delete", item_id: imageId });
          imageId = undefined;
          viewId = newClientId().replaceAll("-", "");
        }
        const sent = handle.send({
          type: "conversation.item.create",
          item: {
            id: config.screen && !respond ? viewId : undefined,
            type: "message",
            role: "user",
            content: [{ type: "input_text", text }],
          },
        });
        if (sent && !respond && spoken) {
          spoken.view = true;
          replyWhenReady(handle);
        }
        return sent && (!respond || createResponse(handle));
      },
      instruct: (text) => {
        handle.send({
          type: "conversation.item.create",
          item: { type: "message", role: "system", content: [{ type: "input_text", text }] },
        });
        createResponse(handle);
      },
      toolResult: (callId, output, respond) => {
        if (config.screen && !pendingCalls.delete(callId)) return;
        const id = config.screen ? newClientId().replaceAll("-", "") : undefined;
        const sent = handle.send({
          type: "conversation.item.create",
          item: { id, type: "function_call_output", call_id: callId, output },
        });
        if (sent && id) screenOutputs.add(id);
        if (config.screen) {
          needsResponse ||= respond;
          if (responseActive || pendingCalls.size || !needsResponse) return;
          needsResponse = false;
        } else if (!respond) return;
        createResponse(handle);
      },
      close: () => handle.close(),
    }),
  );
}
