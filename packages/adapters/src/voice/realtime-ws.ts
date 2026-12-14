import type {
  AdapterContext,
  RealtimeAudioFormat,
  RealtimeVoiceEvent,
  RealtimeVoiceSession,
} from "@rakazo/adapter-kit";
import { getLogger } from "@rakazo/logging";
import WebSocket from "ws";
import { VoiceProviderUnavailableError, voiceRequestError } from "./voice-http.js";

const OPEN_TIMEOUT_MS = 15_000;
const CLOSE_TIMEOUT_MS = 5_000;
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
/** Drop audio writes if the provider socket already has > 1 MiB queued to bound memory/CPU. */
const MAX_BUFFERED_BYTES = 1024 * 1024;

interface RealtimeSocketHandle {
  /** Sends a JSON frame; drops `dropIfBackedUp` audio frames when outbound backpressure is high. */
  send(payload: Record<string, unknown>, options?: { dropIfBackedUp?: boolean }): void;
  markOpened(): void;
  failBeforeOpen(reason: string): void;
  close(): Promise<void>;
}

interface RealtimeSocketConfig {
  providerName: string;
  url: URL;
  headers: Record<string, string>;
  signal?: AbortSignal;
  onOpen(handle: RealtimeSocketHandle): void;
  onMessage(raw: string, handle: RealtimeSocketHandle): void;
  onClose(closedOnPurpose: boolean, lastError: string | undefined): void;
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
      markOpened: () => {
        if (!opened) {
          opened = true;
          clearTimeout(openTimer);
          resolve(session);
        }
      },
      failBeforeOpen: (reason) => {
        if (!opened) {
          lastError = reason;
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
      clearTimeout(openTimer);
      reject(voiceRequestError(res.statusCode ?? 0, config.providerName, "starting a call", null));
      res.resume();
      req.destroy();
    });

    ws.on("open", () => config.onOpen(handle));

    ws.on("message", (data, isBinary) => {
      if (isBinary) return;
      config.onMessage(data.toString(), handle);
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
  error?: { type?: string; code?: string; message?: string };
  response?: {
    output?: { type?: string; call_id?: string; name?: string; arguments?: string }[];
  };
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
 * Opens an OpenAI-protocol realtime WebSocket session (used by OpenAI and xAI).
 * Resolves once the server acknowledges `session.update` with `session.updated`.
 */
export function openOpenAiStyleRealtimeSession(
  config: OpenAiStyleRealtimeConfig,
  context: AdapterContext,
): Promise<RealtimeVoiceSession> {
  const log = getLogger();
  const emit = (event: RealtimeVoiceEvent) => config.onEvent(event);
  // Far-end speech committed but not yet transcribed, and waiters for it to settle.
  let closed = false;
  let untranscribed = 0;
  let committing = false;
  const inputWaiters = new Set<() => void>();
  const settleInput = (force = false) => {
    if (!force && (committing || untranscribed > 0)) return;
    for (const resolve of inputWaiters) resolve();
  };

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
          case "input_audio_buffer.committed":
            committing = false;
            untranscribed += 1;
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
            untranscribed = Math.max(0, untranscribed - 1);
            settleInput();
            return;
          }
          case "conversation.item.input_audio_transcription.failed":
            untranscribed = Math.max(0, untranscribed - 1);
            settleInput();
            return;
          case "response.done":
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
          case "error": {
            const { type, code, message } = event.error ?? {};
            log.warn(`${config.providerName} realtime error`, { errorType: type, errorCode: code });
            if (code === "input_audio_buffer_commit_empty") {
              committing = false;
              settleInput();
            }
            handle.failBeforeOpen(message || code || "The voice service refused the call.");
            return;
          }
        }
      },
      onClose: (closedOnPurpose, error) => {
        closed = true;
        settleInput(true);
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
      finishInput: (timeoutMs) =>
        new Promise<void>((resolve) => {
          if (closed) {
            resolve();
            return;
          }
          const timer = setTimeout(finish, timeoutMs);
          function finish() {
            clearTimeout(timer);
            inputWaiters.delete(finish);
            resolve();
          }
          inputWaiters.add(finish);
          // Speech cut off by the hang-up has not been committed by turn detection yet.
          committing = true;
          handle.send({ type: "input_audio_buffer.commit" });
        }),
      close: () => handle.close(),
    }),
  );
}
