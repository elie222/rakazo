import { once } from "node:events";
import type { IncomingMessage } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { AdapterContext, RealtimeVoiceEvent } from "@rakazo/adapter-kit";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { WebSocket } from "ws";
import { WebSocketServer } from "ws";
import { openXaiRealtimeSession, XAI_REALTIME_MODEL } from "./xai-realtime.js";

const context = {
  operationId: "op",
  traceId: "trace",
  spaceId: "space",
  userId: "user",
  signal: new AbortController().signal,
} as AdapterContext;

describe("xAI realtime session", () => {
  let http: ReturnType<typeof createServer>;
  let wss: WebSocketServer;
  let url: string;
  let upgrades: IncomingMessage[];
  let sockets: WebSocket[];
  let received: Record<string, unknown>[];
  let events: RealtimeVoiceEvent[];

  beforeEach(async () => {
    upgrades = [];
    sockets = [];
    received = [];
    events = [];
    http = createServer();
    wss = new WebSocketServer({ noServer: true });
    http.on("upgrade", (request, socket, head) => {
      upgrades.push(request);
      wss.handleUpgrade(request, socket, head, (ws) => {
        sockets.push(ws);
        ws.on("message", (data) => {
          const event = JSON.parse(data.toString()) as Record<string, unknown>;
          received.push(event);
          if (event.type === "session.update") {
            ws.send(JSON.stringify({ type: "session.updated", session: event.session }));
          }
        });
      });
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    url = `ws://127.0.0.1:${(http.address() as AddressInfo).port}/v1/realtime`;
  });

  afterEach(async () => {
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    http.closeAllConnections();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  });

  it("identifies screen calls even without a response ID and keeps images disabled", async () => {
    const session = await openXaiRealtimeSession(
      {
        apiKey: "test",
        instructions: "Guide",
        tools: [
          { name: "screen", description: "Guide", parameters: { type: "object", properties: {} } },
        ],
        onEvent: (e) => events.push(e),
      },
      context,
      { url },
    );
    expect(session.appendImage).toBeUndefined();
    const send = (type: string) => sockets[0]!.send(JSON.stringify({ type }));
    send("response.created");
    send("input_audio_buffer.speech_started");
    sockets[0]!.send(
      JSON.stringify({
        type: "response.done",
        response: {
          output: [{ type: "function_call", call_id: "late", name: "end_call", arguments: "{}" }],
        },
      }),
    );
    send("response.created");
    sockets[0]!.send(
      JSON.stringify({
        type: "response.done",
        response: {
          output: [{ type: "function_call", call_id: "call", name: "screen", arguments: "{}" }],
        },
      }),
    );
    while (!events.some((event) => event.type === "tool_call" && event.callId === "call"))
      await new Promise((resolve) => setImmediate(resolve));
    expect(events).toMatchObject([
      { type: "speech_started" },
      { type: "tool_call", currentResponse: true, callId: "call" },
    ]);
    await session.close();
  });

  it("configures a 24 kHz PCM session and streams audio and tool calls", async () => {
    const session = await openXaiRealtimeSession(
      {
        apiKey: "xai-test",
        instructions: "Help the user.",
        voiceId: "Ara",
        audioFormat: "pcm16_24k",
        tools: [
          {
            name: "ask_bot",
            description: "Ask the bot to run a tool.",
            parameters: { type: "object", properties: { request: { type: "string" } } },
          },
        ],
        onEvent: (event) => events.push(event),
      },
      context,
      { url },
    );

    expect(upgrades[0]!.url).toBe(`/v1/realtime?model=${XAI_REALTIME_MODEL}`);
    expect(upgrades[0]!.headers.authorization).toBe("Bearer xai-test");
    expect(received[0]).toEqual({
      type: "session.update",
      session: {
        voice: "ara",
        instructions: "Help the user.",
        turn_detection: { type: "server_vad" },
        audio: {
          input: { format: { type: "audio/pcm", rate: 24000 } },
          output: { format: { type: "audio/pcm", rate: 24000 } },
        },
        tools: [
          {
            type: "function",
            name: "ask_bot",
            description: "Ask the bot to run a tool.",
            parameters: { type: "object", properties: { request: { type: "string" } } },
          },
        ],
      },
    });

    session.appendAudio("AAAA");
    while (!received.some((m) => m.type === "input_audio_buffer.append")) {
      await once(sockets[0]!, "message");
    }
    expect(received[1]).toEqual({ type: "input_audio_buffer.append", audio: "AAAA" });

    sockets[0]!.send(JSON.stringify({ type: "response.output_audio.delta", delta: "BBBB" }));
    sockets[0]!.send(JSON.stringify({ type: "input_audio_buffer.speech_started" }));
    while (events.length < 2) await new Promise((resolve) => setImmediate(resolve));
    expect(events).toEqual([{ type: "audio", payload: "BBBB" }, { type: "speech_started" }]);

    await session.close();
  });
});
