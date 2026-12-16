import type {
  AdapterContext,
  RealtimeVoiceSession,
  RealtimeVoiceSessionRequest,
} from "@rakazo/adapter-kit";
import { parseMessagingCommand } from "@rakazo/core";
import { openRealtimeSocket, realtimeAudioFormatSpec } from "../../../voice/realtime-ws.js";
import { liveInstructions, repeatRequest } from "./openai-live.prompt.js";

export const OPENAI_LIVE_MODEL = "gpt-live-1.1";
const FAILURE = "The voice connection failed. Please reconnect.";

type Fragment = { text: string; start: number; end: number };

/** Client delegations carry a timeline offset. Only previously unsubmitted caller audio belongs to a request. */
function takeRequest(parts: Fragment[]) {
  const last = parts.at(-1);
  if (!last) return "";
  let latest = last.text;
  for (let i = parts.length - 2; i >= 0; i--) {
    const part = parts[i]!;
    if (parts[i + 1]!.start - part.end >= 1500) break;
    latest = part.text + latest;
  }
  return parseMessagingCommand(latest.trim()) === "stop"
    ? latest.trim()
    : parts
        .map((part) => part.text)
        .join("")
        .trim();
}

export function openOpenAILiveSession(
  request: RealtimeVoiceSessionRequest,
  context: AdapterContext,
  voice: string,
  url = "wss://api.openai.com/v1/live/sessions",
): Promise<RealtimeVoiceSession> {
  const emit = request.onEvent;
  const seen = new Set<string>();
  const delegated = new Set<string>();
  let pending: Fragment[] = [];
  let through = -1;
  let started = false;
  let closed = false;
  let line: { speaker: "party" | "agent"; text: string } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function flush() {
    clearTimeout(timer);
    if (line?.text.trim())
      emit({ type: "transcript", speaker: line.speaker, text: line.text.trim() });
    line = undefined;
  }
  function finish(error?: string) {
    if (closed) return;
    closed = true;
    flush();
    if (started) emit({ type: "closed", error });
  }
  return openRealtimeSocket(
    {
      providerName: "OpenAI",
      url: new URL(url),
      headers: { Authorization: `Bearer ${request.apiKey}` },
      signal: request.signal,
      onOpen(handle) {
        handle.send({
          type: "session.start",
          session: {
            model: OPENAI_LIVE_MODEL,
            store: false,
            instructions: liveInstructions(request.persona),
            delegation: { type: "client" },
            audio: { format: realtimeAudioFormatSpec("pcm16_24k"), output: { voice } },
          },
        });
      },
      onMessage(raw, handle) {
        if (closed) return;
        let event: Record<string, unknown>;
        try {
          event = JSON.parse(raw);
        } catch {
          return;
        }
        if (!event || typeof event !== "object") return;
        const fail = () => {
          if (!started) handle.failBeforeOpen(FAILURE);
          finish(FAILURE);
          void handle.close();
        };
        switch (event.type) {
          case "session.started":
            started = true;
            handle.markOpened();
            return;
          case "error":
            return fail();
          case "session.closed":
            if (!started) return fail();
            finish();
            void handle.close();
            return;
        }
        if (!started) return;
        if (event.type === "session.output_audio.delta") {
          if (typeof event.delta === "string" && event.delta)
            emit({ type: "audio", payload: event.delta });
          return;
        }
        if (
          event.type === "session.input_transcript.delta" ||
          event.type === "session.output_transcript.delta"
        ) {
          const { event_id: id, delta, start_ms: start, end_ms: end } = event;
          if (
            typeof id !== "string" ||
            !id ||
            seen.has(id) ||
            typeof delta !== "string" ||
            typeof start !== "number" ||
            typeof end !== "number" ||
            start < 0 ||
            end < start
          )
            return;
          if (seen.size >= 20000 || delta.length > 12000) return fail();
          seen.add(id);
          const speaker = event.type === "session.input_transcript.delta" ? "party" : "agent";
          if (speaker === "party" && end > through) pending.push({ text: delta, start, end });
          // Group display fragments independently of delegation, including overlapping speech.
          if (line && line.speaker !== speaker) flush();
          line ??= { speaker, text: "" };
          line.text += delta;
          clearTimeout(timer);
          if (line.text.length >= 2000) flush();
          else timer = setTimeout(flush, 750);
          return;
        }
        if (event.type !== "session.delegation.created") return;
        const d = event.delegation;
        const offset = event.offset_ms;
        if (
          !d ||
          typeof d !== "object" ||
          !("target" in d) ||
          d.target !== "client" ||
          !("id" in d) ||
          typeof d.id !== "string" ||
          !d.id ||
          delegated.has(d.id) ||
          typeof offset !== "number" ||
          offset < 0
        )
          return;
        if (delegated.size >= 1000) return fail();
        delegated.add(d.id);
        flush();
        const text = takeRequest(pending.filter((part) => part.end <= offset));
        through = Math.max(through, offset);
        pending = pending.filter((part) => part.end > through);
        if (!text || text.length > 12000) {
          handle.send({
            type: "session.commentary.append",
            delegation_id: d.id,
            content: repeatRequest,
          });
          return;
        }
        emit({
          type: "tool_call",
          callId: d.id,
          name: "ask_bot",
          arguments: JSON.stringify({ request: text }),
        });
      },
      onClose(intentional) {
        finish(intentional ? undefined : FAILURE);
      },
    },
    context,
    (handle) => {
      function append(id: string | null, text: string, silent = false) {
        if (closed) return;
        // Each append allows 500 tokens. Bound UTF-8 bytes without splitting code points.
        let content = "";
        let size = 0;
        const send = () =>
          handle.send({
            type: silent ? "session.thinking.append" : "session.commentary.append",
            delegation_id: id,
            content,
          });
        for (const char of text) {
          const length = Buffer.byteLength(char);
          if (size + length > 450) {
            send();
            content = "";
            size = 0;
          }
          size += length;
          content += char;
        }
        if (content) send();
      }
      return {
        appendAudio: (audio) =>
          !closed &&
          handle.send({ type: "session.input_audio.append", audio }, { dropIfBackedUp: true }),
        flushTranscript: flush,
        progress: append,
        instruct: (text, silent) => append(null, text, silent),
        toolResult: (id, text, respond) => append(id, text, !respond),
        close: async () => {
          if (!closed) handle.send({ type: "session.close" });
          flush();
          await handle.close();
        },
      };
    },
  );
}
