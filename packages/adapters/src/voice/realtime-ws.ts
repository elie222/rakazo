import { Readable } from "node:stream";
import type {
  AdapterContext,
  RealtimeAudioFormat,
  RealtimeVoiceEvent,
  RealtimeVoiceSession,
} from "@rakazo/adapter-kit";
import { bestEffort, getLogger } from "@rakazo/logging";
import WebSocket from "ws";
import {
  readVoiceJson,
  VoiceProviderUnavailableError,
  voiceAccountIssue,
  voiceRequestError,
} from "./voice-http.js";

const OPEN_TIMEOUT_MS = 15_000;
const CLOSE_TIMEOUT_MS = 5_000;
const REFUSAL_BODY_TIMEOUT_MS = 2_000;
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
/** Drop audio writes if the provider socket already has > 1 MiB queued to bound memory/CPU. */
const MAX_BUFFERED_BYTES = 1024 * 1024;

const upgradeRefusal = Symbol("upgradeRefusal");
type UpgradeRefusal = "rate_limited" | "refused";

/**
 * A rate limit refuses the upgrade too, but the caller can retry without changing settings. Any
 * other answer that is not an upgrade, a redirect or a plain 200 included, opened no session.
 */
export function realtimeUpgradeError(status: number, provider: string): Error {
  const error = voiceRequestError(status, provider, "starting a call", null);
  if (status >= 500 || status === 408) return error;
  const refusal: UpgradeRefusal = status === 429 ? "rate_limited" : "refused";
  return Object.assign(error, { [upgradeRefusal]: refusal });
}

export function realtimeUpgradeRefusal(error: unknown): UpgradeRefusal | undefined {
  return error instanceof Error && upgradeRefusal in error
    ? (error[upgradeRefusal] as UpgradeRefusal)
    : undefined;
}

interface RealtimeSocketHandle {
  /** Sends a JSON frame; drops `dropIfBackedUp` audio frames when outbound backpressure is high. */
  send(payload: Record<string, unknown>, options?: { dropIfBackedUp?: boolean }): void;
  readonly opened: boolean;
  markOpened(): void;
  fail(error: Error): void;
  close(): Promise<void>;
}

interface RealtimeSocketConfig {
  providerName: string;
  url: URL;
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
 * Shared WebSocket lifecycle for realtime voice adapters:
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

    let session: T;
    const handle: RealtimeSocketHandle = {
      send: (payload, options) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (options?.dropIfBackedUp && ws.bufferedAmount > MAX_BUFFERED_BYTES) return;
        ws.send(JSON.stringify(payload));
      },
      get opened() {
        return opened;
      },
      markOpened: () => {
        if (!opened) {
          opened = true;
          clearTimeout(openTimer);
          resolve(session);
        }
      },
      fail: (error) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        lastError = error.message;
        if (!opened) reject(error);
        ws.terminate();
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

    ws.on("unexpected-response", async (req, res) => {
      const status = res.statusCode ?? 0;
      lastError = `handshake ${status}`;
      // The provider has answered, so the open deadline no longer applies: a refusal whose body
      // stalls stays a refusal. Only the classification leaves this handler.
      clearTimeout(openTimer);
      for (const signal of signals) signal.removeEventListener("abort", onAbort);
      // A stop still ends the wait; the status alone then classifies the refusal.
      const stopBody = () => res.destroy();
      const bodyTimer = status === 429 ? setTimeout(stopBody, REFUSAL_BODY_TIMEOUT_MS) : undefined;
      if (bodyTimer) for (const signal of signals) signal.addEventListener("abort", stopBody);
      const body =
        status === 429
          ? await bestEffort(
              "read a voice upgrade refusal",
              readVoiceJson(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>)),
            )
          : null;
      clearTimeout(bodyTimer);
      for (const signal of signals) signal.removeEventListener("abort", stopBody);
      const outOfCredit = voiceAccountIssue(status, body) === "VOICE_OUT_OF_CREDIT";
      reject(realtimeUpgradeError(outOfCredit ? 402 : status, config.providerName));
      res.destroy();
      req.destroy();
    });

    ws.on("open", () => config.onOpen(handle));

    ws.on("message", (data, isBinary) => {
      if ((isBinary && !config.acceptBinaryJson) || ws.readyState !== WebSocket.OPEN) return;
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

interface ServerEvent {
  type?: string;
  delta?: string;
  transcript?: string;
  error?: { type?: string; code?: string | number };
  response?: {
    status?: string;
    status_details?: { error?: ServerEvent["error"] };
    output?: { type?: string; call_id?: string; name?: string; arguments?: string }[];
  };
}

/** Only explicit fatal errors end an established session. Never forward provider text. */
export function realtimeError(
  provider: string,
  reason: string | number | undefined,
  reply = false,
): Error | undefined {
  switch (reason) {
    case 401:
    case 403:
    case "401":
    case "403":
    case "invalid_api_key":
    case "authentication_error":
    case "permission_denied":
    case "insufficient_permissions":
      return voiceRequestError(403, provider, "starting a call", null);
    case 402:
    case "402":
    case "insufficient_quota":
    case "insufficient_credits":
      return voiceRequestError(402, provider, "starting a call", null);
    case "server_error":
      return reply ? undefined : new VoiceProviderUnavailableError();
    case "session_expired":
    case "session_limit_exceeded":
      return new VoiceProviderUnavailableError();
    default:
      return undefined;
  }
}

interface OpenAiStyleRealtimeConfig {
  providerName: string;
  url: URL;
  apiKey: string;
  sessionUpdate: Record<string, unknown>;
  onEvent: (event: RealtimeVoiceEvent) => void;
  signal?: AbortSignal;
}

/** Wire format descriptor for OpenAI/xAI Realtime `session.update` audio blocks. */
export function realtimeAudioFormatSpec(
  format: RealtimeAudioFormat = "pcmu_8k",
): { type: "audio/pcmu" } | { type: "audio/pcm"; rate: 24000 } {
  return format === "pcm16_24k" ? { type: "audio/pcm", rate: 24000 } : { type: "audio/pcmu" };
}

/**
 * Opens an OpenAI-protocol realtime WebSocket session.
 * Resolves once the server acknowledges `session.update` with `session.updated`.
 */
export function openOpenAiStyleRealtimeSession(
  config: OpenAiStyleRealtimeConfig,
  context: AdapterContext,
): Promise<RealtimeVoiceSession> {
  const log = getLogger();
  const emit = (event: RealtimeVoiceEvent) => config.onEvent(event);

  return openRealtimeSocket<RealtimeVoiceSession>(
    {
      providerName: config.providerName,
      url: config.url,
      headers: { authorization: `Bearer ${config.apiKey}` },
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
        switch (event.type) {
          case "session.updated":
            handle.markOpened();
            return;
          case "response.output_audio.delta":
          case "response.audio.delta":
            if (event.delta) emit({ type: "audio", payload: event.delta });
            return;
          case "input_audio_buffer.speech_started":
            emit({ type: "speech_started" });
            return;
          case "response.output_audio_transcript.done":
          case "response.audio_transcript.done": {
            const text = event.transcript?.trim();
            if (text) emit({ type: "transcript", speaker: "agent", text });
            return;
          }
          case "conversation.item.input_audio_transcription.completed": {
            const text = event.transcript?.trim();
            if (text) emit({ type: "transcript", speaker: "party", text });
            return;
          }
          case "response.done": {
            if (event.response?.status === "failed") {
              const { type, code } = event.response.status_details?.error ?? {};
              log.warn(`${config.providerName} realtime reply failed`, {
                errorType: type,
                errorCode: code,
              });
              const failure =
                realtimeError(config.providerName, code, true) ??
                realtimeError(config.providerName, type, true);
              if (failure) handle.fail(failure);
              return;
            }
            // A reply cut short, by the caller talking over it for example, never finished its calls.
            const status = event.response?.status;
            if (status && status !== "completed") return;
            for (const item of event.response?.output ?? []) {
              if (item.type !== "function_call" || !item.call_id || !item.name) continue;
              emit({
                type: "tool_call",
                callId: item.call_id,
                name: item.name,
                arguments: item.arguments ?? "{}",
              });
            }
            return;
          }
          case "error": {
            const { type, code } = event.error ?? {};
            log.warn(`${config.providerName} realtime error`, { errorType: type, errorCode: code });
            // A rejected item (for example after interruption) need not end an active session.
            const failure =
              realtimeError(config.providerName, code) ?? realtimeError(config.providerName, type);
            if (failure || !handle.opened)
              handle.fail(failure ?? new VoiceProviderUnavailableError());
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
      appendAudio: (audio) =>
        handle.send({ type: "input_audio_buffer.append", audio }, { dropIfBackedUp: true }),
      instruct: (text) => {
        handle.send({
          type: "conversation.item.create",
          item: { type: "message", role: "system", content: [{ type: "input_text", text }] },
        });
        handle.send({ type: "response.create" });
      },
      toolResult: (callId, output, respond) => {
        handle.send({
          type: "conversation.item.create",
          item: { type: "function_call_output", call_id: callId, output },
        });
        if (respond) handle.send({ type: "response.create" });
      },
      close: () => handle.close(),
    }),
  );
}
