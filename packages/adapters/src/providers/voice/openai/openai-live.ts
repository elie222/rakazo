import type {
  AdapterContext,
  VoiceConversation,
  VoiceConversationRequest,
} from "@rakazo/adapter-kit";
import type { VoiceConversationEvent } from "@rakazo/contracts";
import { VoiceConversationEventSchema } from "@rakazo/contracts";
import { deadlineSignal } from "@rakazo/core";
import WebSocket from "ws";
import { readVoiceJson, voiceRequestError } from "../../../voice/voice-http.js";

const FAILURE = "The voice connection failed. Please reconnect.";
export const LIVE_MODEL = "gpt-live-1.1";
function liveVoiceConfiguration(input: Pick<VoiceConversationRequest, "voiceId" | "instructions">) {
  return {
    model: LIVE_MODEL,
    store: false,
    instructions: input.instructions,
    client: { data_channel: { allowed_client_events: [], allowed_server_events: [] } },
    delegation: { type: "client" },
    audio: {
      output: {
        voice: ["nova", "onyx", "fable"].includes(input.voiceId) ? "marin" : input.voiceId,
      },
    },
  };
}

function decodeLiveVoiceEvent(input: unknown): VoiceConversationEvent | null {
  if (!input || typeof input !== "object") return null;
  const e = input as Record<string, unknown>;
  let candidate: unknown;
  switch (e.type) {
    case "session.started":
      candidate = { type: "ready" };
      break;
    case "session.closed":
      candidate = { type: "closed" };
      break;
    case "error":
      candidate = { type: "error", message: FAILURE };
      break;
    case "session.delegation.created": {
      const d = e.delegation as Record<string, unknown> | undefined;
      if (d?.target !== "client") return null;
      candidate = { type: "delegation", id: d.id, offsetMs: e.offset_ms };
      break;
    }
    case "session.input_transcript.delta":
    case "session.output_transcript.delta":
      candidate = {
        type: "transcript",
        id: e.event_id,
        role: e.type === "session.input_transcript.delta" ? "user" : "bot",
        text: e.delta,
        startMs: e.start_ms,
        endMs: e.end_ms,
      };
      break;
    default:
      return null;
  }
  const parsed = VoiceConversationEventSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

function commentaryChunks(content: string): string[] {
  const chunks: string[] = [];
  const encoder = new TextEncoder();
  let bytes = 0;
  let chunk = "";
  for (const character of content) {
    const size = encoder.encode(character).length;
    if (size + bytes > 450) {
      chunks.push(chunk);
      chunk = "";
      bytes = 0;
    }
    bytes += size;
    chunk += character;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

export async function openOpenAILiveSession(
  request: VoiceConversationRequest,
  context: AdapterContext,
  apiRoot = "https://api.openai.com/v1",
): Promise<VoiceConversation> {
  const response = await fetch(`${apiRoot}/live/sessions`, {
    method: "POST",
    redirect: "error",
    headers: { Authorization: `Bearer ${request.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      session: liveVoiceConfiguration(request),
      transport: { type: "webrtc", sdp: request.offerSdp },
    }),
    signal: deadlineSignal(20_000, context.signal),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw voiceRequestError(response.status, "OpenAI", "starting a live call", null);
  }
  const result = (await readVoiceJson(response, { requireValid: true })) as {
    session?: { id?: unknown };
    transport?: { sdp?: unknown };
  };
  if (
    typeof result?.session?.id !== "string" ||
    !result.session.id.length ||
    result.session.id.length > 200 ||
    typeof result.transport?.sdp !== "string" ||
    !result.transport.sdp.length ||
    result.transport.sdp.length > 65536
  )
    throw new Error(FAILURE);
  const socket = new WebSocket(
    `${apiRoot.replace(/^http/, "ws")}/live/sessions/${encodeURIComponent(result.session.id)}/attach`,
    {
      headers: { Authorization: `Bearer ${request.apiKey}` },
      handshakeTimeout: 10_000,
      maxPayload: 1024 * 1024,
    },
  );
  let seconds: number | undefined;
  const queue: VoiceConversationEvent[] = [];
  let wake: (() => void) | undefined;
  let done = false;
  let closePromise: Promise<void> | undefined;
  let final: (() => void) | undefined;
  const finalized = new Promise<void>((resolve) => {
    final = resolve;
  });
  const push = (event: VoiceConversationEvent) => {
    if (done) return;
    if (queue.length >= 512) {
      socket.terminate();
      return;
    }
    queue.push(event);
    wake?.();
    wake = undefined;
  };
  socket.on("message", (raw) => {
    let event: VoiceConversationEvent | null;
    try {
      const data = JSON.parse(raw.toString());
      event = decodeLiveVoiceEvent(data);
      if (
        event?.type === "closed" &&
        Number.isSafeInteger(data.usage?.seconds) &&
        data.usage.seconds >= 0
      )
        seconds = data.usage.seconds;
    } catch {
      return;
    }
    if (!event) return;
    push(event);
    if (event.type === "closed") {
      final?.();
      done = true;
      wake?.();
    }
  });
  socket.on("error", () => push({ type: "error", message: FAILURE }));
  socket.on("close", () => {
    if (!done) push({ type: "error", message: FAILURE });
    done = true;
    final?.();
    wake?.();
  });
  const close = () =>
    (closePromise ??= (async () => {
      clearInterval(heartbeat);
      clearTimeout(limit);
      context.signal.removeEventListener("abort", aborted);
      if (socket.readyState === WebSocket.OPEN && !done) {
        socket.send(JSON.stringify({ type: "session.close" }));
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          finalized,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 2000);
          }),
        ]);
        clearTimeout(timer);
      }
      push({ type: "closed" });
      done = true;
      socket.terminate();
      wake?.();
    })());
  const aborted = () => {
    void close();
  };
  const heartbeat = setInterval(() => push({ type: "heartbeat" }), 10_000);
  const limit = setTimeout(() => {
    push({
      type: "error",
      message: "The call reached its 30-minute limit. Start another call to continue.",
    });
    void close();
  }, 30 * 60_000);
  context.signal.addEventListener("abort", aborted, { once: true });
  try {
    if (context.signal.aborted) throw new Error("Call cancelled.");
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", () => reject(new Error(FAILURE)));
      socket.once("close", () => reject(new Error(FAILURE)));
    });
    if (context.signal.aborted) {
      await close();
      throw new Error("Call cancelled.");
    }
    // WebRTC creation already starts Live; attaching sideband needs no session.start or replay.
    if (request.greeting)
      for (const part of commentaryChunks(request.greeting))
        socket.send(
          JSON.stringify({
            type: "session.commentary.append",
            delegation_id: null,
            content: part,
          }),
        );
  } catch (error) {
    await close();
    throw error;
  }
  return {
    finalSeconds: () => seconds,
    sessionId: result.session.id,
    answerSdp: result.transport.sdp,
    events: (async function* () {
      try {
        while (!done || queue.length) {
          const event = queue.shift();
          if (event) yield event;
          else
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
        }
      } finally {
        await close();
      }
    })(),
    respond(delegationId, content, silent) {
      if (done || closePromise || socket.readyState !== WebSocket.OPEN) return;
      // UTF-8 bytes conservatively bound tokens without cutting words from the result.
      for (const part of commentaryChunks(content))
        socket.send(
          JSON.stringify({
            type: silent ? "session.thinking.append" : "session.commentary.append",
            delegation_id: delegationId,
            content: part,
          }),
        );
    },
    close,
  };
}
