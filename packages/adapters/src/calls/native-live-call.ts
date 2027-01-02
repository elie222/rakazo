import { randomUUID } from "node:crypto";
import { buildLiveVoiceWsUrl } from "@rakazo/contracts/voice-live";
import { LiveVoiceLink } from "@rakazo/core";
import WebSocket from "ws";
import * as z from "zod";

const startCall = z.strictObject({
  type: z.literal("start"),
  origin: z.string().url().max(300),
  callId: z.uuid().optional(),
  botId: z.string().min(1).max(200),
  spaceId: z.string().min(1).max(200),
  token: z
    .string()
    .min(1)
    .max(8192)
    .regex(/^[!-~]+$/),
  language: z.string().max(64).optional(),
});

const command = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("playback_ready") }),
  z.strictObject({ type: z.literal("text"), text: z.string().trim().min(1).max(4000) }),
  z.strictObject({ type: z.literal("audio"), payload: z.string().min(1).max(2560).base64() }),
  z.strictObject({ type: z.literal("end") }),
]);

// Blood passes its selected server and bearer through a private pipe. Keep both
// out of command lines, diagnostics and any redirected WebSocket handshakes.
function callOrigin(raw: string) {
  const url = new URL(raw);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/" ||
    raw.includes("\\")
  )
    return null;
  if (url.protocol === "https:") return url.origin;
  if (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
    return url.origin;
  return null;
}

export function nativeLiveCall(write: (line: string) => boolean, done: () => void) {
  let link: LiveVoiceLink | undefined;
  let closed = false;
  let ready = false;
  let pending = "";
  function end(failed = false) {
    if (closed) return;
    closed = true;
    link?.end();
    if (failed) write('{"type":"closed","error":"Call disconnected."}\n');
    done();
  }
  function emit(value: unknown) {
    if (closed) return;
    const line = `${JSON.stringify(value)}\n`;
    if (Buffer.byteLength(line) > 65536 || !write(line)) end(true);
  }
  function receive(line: string) {
    const value: unknown = JSON.parse(line);
    if (!link) {
      const {
        origin,
        token,
        botId,
        spaceId,
        language,
        callId = randomUUID(),
      } = startCall.parse(value);
      const baseUrl = callOrigin(origin);
      if (!baseUrl) return end(true);
      link = new LiveVoiceLink({
        open(resume) {
          const url = buildLiveVoiceWsUrl({ baseUrl, callId, botId, spaceId, language, resume });
          return new WebSocket(url, {
            headers: { authorization: `Bearer ${token}` },
            perMessageDeflate: false,
            followRedirects: false,
            handshakeTimeout: 10000,
            maxPayload: 1024 * 1024,
          });
        },
        onAway: () => emit({ type: "away" }),
        onBack: () => emit({ type: "back" }),
        onLost: () => end(true),
        onMessage(message) {
          if (message.type === "ready") {
            if (message.screen || message.callId !== callId) return end(true);
            ready = true;
            // Only the shared link needs the secret for resuming a call.
            emit({ type: "ready", callId, provider: message.provider });
          } else if (message.type === "audio") {
            if (
              typeof message.payload !== "string" ||
              !z.base64().safeParse(message.payload).success
            )
              return end(true);
            const clip = Buffer.from(message.payload, "base64");
            if (!clip.length || clip.length % 2) return end(true);
            for (let i = 0; i < clip.length && !closed; i += 12000) {
              emit({
                type: "audio",
                payload: clip.subarray(i, i + 12000).toString("base64"),
                pauseMs: i === 0 ? Math.max(0, Math.min(1000, message.pauseMs ?? 0)) : 0,
              });
            }
          } else if (message.type === "closed") {
            emit({
              type: "closed",
              error: message.error ? "Call disconnected." : undefined,
              farewell: message.farewell,
            });
            end();
          } else {
            emit(message);
          }
        },
      });
      return;
    }
    const input = command.parse(value);
    if (input.type === "end") return end();
    if (!ready) return end(true);
    if (input.type === "playback_ready") link.playbackReady();
    if (input.type === "text") link.send(input);
    if (input.type === "audio") {
      if (Buffer.from(input.payload, "base64").length % 2) return end(true);
      link.sendAudio(input.payload);
    }
  }
  return {
    push(data: string) {
      if (closed) return;
      try {
        pending += data;
        let pos = pending.indexOf("\n");
        while (pos >= 0 && !closed) {
          if (pos > 16384) return end(true);
          const line = pending.slice(0, pos);
          pending = pending.slice(pos + 1);
          receive(line);
          pos = pending.indexOf("\n");
        }
        if (pending.length > 16384) end(true);
      } catch {
        end(true);
      }
    },
    end,
  };
}
