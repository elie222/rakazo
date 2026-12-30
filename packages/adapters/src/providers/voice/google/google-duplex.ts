import type {
  AdapterContext,
  RealtimeVoiceSession,
  RealtimeVoiceSessionRequest,
} from "@rakazo/adapter-kit";
import { openRealtimeSocket } from "../../../voice/realtime-ws.js";

export const DUPLEX_MODEL = "gemini-live-duplex-1";

interface DuplexEvent {
  event_type: string;
  transcript_id: string;
  source: "user" | "model";
  text: string;
  transcription_type: string;
  stream_id: string;
  data: string;
  call_id: string;
  name: string;
  arguments: unknown;
  error?: { code?: number };
}

export function openGoogleDuplex(
  request: RealtimeVoiceSessionRequest,
  context: AdapterContext,
  url: string | undefined,
  encode: (audio: string) => string,
  decode: (audio: string) => string,
) {
  const captions = new Map<string, { speaker: "party" | "agent"; text: string }>();
  const calls = new Map<string, string>();
  const emit = request.onEvent;
  // Text is only taken at creation, so earlier chat cannot wait for the caller to speak.
  const input = [request.delegation?.context, request.initialHistory].filter(Boolean).join("\n\n");
  const flush = (id: string) => {
    const line = captions.get(id);
    captions.delete(id);
    if (line && !line.text.trim()) request.onCaption?.(line.speaker, "");
    if (line?.text.trim())
      emit({ type: "transcript", speaker: line.speaker, text: line.text.trim() });
  };
  let timer: ReturnType<typeof setInterval> | undefined;
  let last = 0;
  let ready = false;
  let failed = false;
  const audio = (data: string) => ({ event_type: "input.audio.append", data });
  return openRealtimeSocket<RealtimeVoiceSession>(
    {
      providerName: "Google Gemini",
      url: new URL(url ?? "wss://generativelanguage.googleapis.com/v1beta/interactions/live"),
      headers: { "x-goog-api-key": request.apiKey },
      signal: request.signal,
      acceptBinaryJson: true,
      onOpen(handle) {
        handle.send({
          event_type: "interaction.create",
          model: DUPLEX_MODEL,
          store: false,
          system_instruction: request.instructions,
          ...(input ? { input, input_mode: "silent" } : {}),
          tools: request.tools.map(({ name, description, parameters }) => ({
            type: "function",
            name,
            description,
            parameters,
          })),
          generation_config: {
            audio_config: { input_stream: "audio/pcm;rate=16000" },
            speech_config: [{ voice: request.voiceId || "Aoede" }],
          },
        });
      },
      onMessage(raw, handle) {
        let e: DuplexEvent;
        try {
          e = JSON.parse(raw);
        } catch {
          return;
        }
        switch (e.event_type) {
          case "interaction.created": {
            if (ready) return;
            ready = true;
            handle.markOpened();
            // The model's clock stops without input, including while the mic is muted.
            const silence = audio(Buffer.alloc(6400).toString("base64"));
            last = Date.now();
            timer = setInterval(() => {
              if (Date.now() - last >= 190) handle.send(silence, { dropIfBackedUp: true });
            }, 200);
            return;
          }
          case "output.audio.append":
            if (e.data && Buffer.from(e.data, "base64").some((byte) => byte !== 0))
              emit({ type: "audio", payload: decode(e.data), itemId: e.stream_id });
            return;
          case "output.transcript.start":
            captions.set(e.transcript_id, {
              speaker: e.source === "user" ? "party" : "agent",
              text: "",
            });
            return;
          case "output.transcript.delta": {
            const line = captions.get(e.transcript_id);
            if (!line || !e.text) return;
            const preview = line.text + e.text;
            if (e.transcription_type === "final") line.text = preview;
            request.onCaption?.(line.speaker, preview);
            return;
          }
          case "output.transcript.stop":
            return flush(e.transcript_id);
          case "function_call":
            if (!e.call_id || !request.tools.some((t) => t.name === e.name) || calls.has(e.call_id))
              return;
            for (const [id, line] of captions) if (line.speaker === "party") flush(id);
            calls.set(e.call_id, e.name);
            emit({
              type: "tool_call",
              callId: e.call_id,
              name: e.name,
              arguments: JSON.stringify(e.arguments ?? {}),
            });
            return;
          case "error":
            if (!ready)
              return handle.failBeforeOpen("Gemini Live Duplex refused the call", e.error?.code);
            failed = true;
            void handle.close();
            return;
          case "interaction.completed":
          case "interaction.cancelled":
            void handle.close();
        }
      },
      onClose(intentional, error) {
        clearInterval(timer);
        for (const id of captions.keys()) flush(id);
        emit(intentional && !failed ? { type: "closed" } : { type: "closed", error });
      },
    },
    context,
    (handle) => ({
      appendAudio(payload, replay) {
        last = Date.now();
        return handle.send(audio(encode(payload)), { dropIfBackedUp: !replay });
      },
      toolResult(callId, output) {
        const name = calls.get(callId);
        if (!name) return;
        calls.delete(callId);
        handle.send({
          event_type: "function_result",
          call_id: callId,
          name,
          is_error: false,
          result: { output },
        });
      },
      // Duplex only accepts discrete text at creation. Later updates remain in chat.
      instruct() {},
      async close() {
        clearInterval(timer);
        for (const id of captions.keys()) flush(id);
        handle.send({ event_type: "interaction.complete" });
        await handle.close();
      },
    }),
  );
}
