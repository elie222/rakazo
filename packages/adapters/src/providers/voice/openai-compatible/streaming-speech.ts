import type { LookupFunction } from "node:net";
import type {
  AdapterContext,
  StreamingVoiceRequest,
  StreamingVoiceSession,
} from "@rakazo/adapter-kit";
import {
  cancelResponseBody,
  MAX_TRANSCRIPTION_RESPONSE_BYTES,
  MAX_VOICE_AUDIO_BYTES,
  withAbort,
} from "@rakazo/core";
import {
  openAiErrorStatus,
  openRealtimeSocket,
  realtimeAudioFormatSpec,
} from "../../../voice/realtime-ws.js";
import { voiceLanguageHint } from "../../../voice/voice-http.js";

/** Only the transcription protocol is accepted on this socket. The caller owns the conversation. */
export function openStreamingSpeech(
  request: StreamingVoiceRequest,
  context: AdapterContext,
  server: {
    providerName: string;
    url: URL;
    lookup: LookupFunction;
    headers: Record<string, string>;
    model: string;
    prompt?: string;
  },
  speak: StreamingVoiceSession["speak"],
): Promise<StreamingVoiceSession> {
  const language = voiceLanguageHint(request.language);
  const { onEvent } = request;
  server.url.searchParams.set("intent", "transcription");
  // Final transcripts can arrive out of order. Commit order is speech order.
  const pending = new Map<string, string | undefined>();
  const failed = () =>
    onEvent({ type: "closed", error: "The voice service could not transcribe the call." });
  let ready = false;
  let speaking: string | undefined;
  return openRealtimeSocket(
    {
      ...server,
      signal: request.signal,
      onOpen(handle) {
        handle.send({
          type: "session.update",
          session: {
            type: "transcription",
            audio: {
              input: {
                format: realtimeAudioFormatSpec("pcm16_24k"),
                transcription: {
                  model: server.model,
                  ...(server.prompt ? { prompt: server.prompt } : {}),
                  ...(language?.length === 2 ? { language } : {}),
                },
                turn_detection: { type: "server_vad" },
              },
            },
          },
        });
      },
      onMessage(raw, handle) {
        let event: {
          type?: string;
          item_id?: string;
          transcript?: string;
          error?: Parameters<typeof openAiErrorStatus>[0];
        };
        try {
          event = JSON.parse(raw);
        } catch {
          return;
        }
        const id = event?.item_id;
        switch (event?.type) {
          case "session.updated":
            ready = true;
            handle.markOpened();
            return;
          case "error":
          case "conversation.item.input_audio_transcription.failed":
            if (ready) failed();
            else
              handle.failBeforeOpen("Transcription was refused.", openAiErrorStatus(event.error));
            return;
          case "input_audio_buffer.speech_started":
            if (!ready) return;
            if (typeof id !== "string" || !id || id.length > 256) return failed();
            speaking = id;
            onEvent({ type: "speech_started", itemId: id });
            return;
          case "input_audio_buffer.committed":
            if (!ready || typeof id !== "string" || pending.has(id)) return;
            if (pending.size >= 32 || id.length > 256) return failed();
            if (speaking === id) speaking = undefined;
            pending.set(id, undefined);
            return;
          case "conversation.item.input_audio_transcription.completed":
            if (!id || !pending.has(id) || pending.get(id) !== undefined) return;
            if (
              typeof event.transcript !== "string" ||
              Buffer.byteLength(event.transcript) > MAX_TRANSCRIPTION_RESPONSE_BYTES
            )
              return failed();
            pending.set(id, event.transcript.trim());
            for (const [itemId, text] of pending) {
              if (text === undefined) break;
              pending.delete(itemId);
              if (text) onEvent({ type: "transcript", speaker: "party", text, itemId });
            }
            // An empty final can be the last outstanding item after a real utterance.
            if (!speaking && !pending.size) onEvent({ type: "transcription_idle" });
        }
      },
      onClose: (intentional, error) =>
        onEvent(intentional ? { type: "closed" } : { type: "closed", error }),
    },
    context,
    (handle) => ({
      appendAudio: (audio) =>
        handle.send({ type: "input_audio_buffer.append", audio }, { dropIfBackedUp: true }),
      speak,
      close: () => handle.close(),
    }),
  );
}

/** Each browser audio frame must contain whole 16-bit samples, even across odd HTTP chunks. */
export async function streamPcm(
  response: Response,
  signal: AbortSignal,
  writeAudio: (payload: string) => Promise<void>,
) {
  const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (
    !response.ok ||
    !response.body ||
    (type && type !== "audio/pcm" && type !== "application/octet-stream")
  ) {
    cancelResponseBody(response);
    throw new Error("The voice service did not return PCM audio.");
  }
  const reader = response.body.getReader();
  let carry: number | undefined;
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await withAbort(reader.read(), signal);
      signal.throwIfAborted();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_VOICE_AUDIO_BYTES) throw new Error("Voice response is too large.");
      const data =
        carry === undefined ? Buffer.from(value) : Buffer.concat([Buffer.from([carry]), value]);
      const end = data.length - (data.length % 2);
      carry = data[end];
      for (let start = 0; start < end; start += 8192) {
        signal.throwIfAborted();
        const frame = data.toString("base64", start, Math.min(start + 8192, end));
        await withAbort(writeAudio(frame), signal);
      }
    }
    if (!bytes || carry !== undefined) throw new Error("Incomplete voice audio.");
  } finally {
    reader.releaseLock();
    cancelResponseBody(response);
  }
}
