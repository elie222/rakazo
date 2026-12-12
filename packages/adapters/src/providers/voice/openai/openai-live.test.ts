import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { AdapterContext } from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
import { expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { openOpenAILiveSession } from "./openai-live.js";

it.each([undefined, "Fixture opening line"])(
  "negotiates restricted WebRTC with greeting %s, concurrent speech and work, and final usage",
  async (greeting) => {
    let offer: unknown;
    const fixture = createServer(async (req, res) => {
      expect(req.url).toBe("/v1/live/sessions");
      expect(req.headers.authorization).toBe("Bearer fixture-key");
      const parts = [];
      for await (const part of req) parts.push(part);
      offer = JSON.parse(Buffer.concat(parts).toString());
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ session: { id: "fixture" }, transport: { sdp: "answer" } }));
    });
    const control = new WebSocketServer({ server: fixture });
    const commands: unknown[] = [];
    const started = deferred();
    control.on("connection", (ws, req) => {
      expect(req.url).toBe("/v1/live/sessions/fixture/attach");
      expect(req.headers.authorization).toBe("Bearer fixture-key");
      for (const event of [
        { type: "session.started" },
        {
          type: "session.delegation.created",
          delegation: { target: "client", id: "d" },
          offset_ms: 10,
        },
        {
          type: "session.output_transcript.delta",
          event_id: "out",
          delta: "Okay",
          start_ms: 10,
          end_ms: 30,
        },
        {
          type: "session.input_transcript.delta",
          event_id: "in",
          delta: "Actually",
          start_ms: 15,
          end_ms: 40,
        },
        { type: "session.usage.updated", usage: { seconds: 4 } },
        { type: "session.started" },
      ])
        ws.send(JSON.stringify(event));
      ws.on("message", (raw) => {
        const command = JSON.parse(raw.toString());
        commands.push(command);
        if (command.type === "session.close")
          ws.send(JSON.stringify({ type: "session.closed", usage: { seconds: 7 } }));
      });
      started.resolve();
    });
    fixture.listen(0, "127.0.0.1");
    await once(fixture, "listening");
    const abort = new AbortController();
    try {
      const session = await openOpenAILiveSession(
        {
          apiKey: "fixture-key",
          voiceId: "marin",
          instructions: "Fixture",
          offerSdp: "offer",
          greeting,
        },
        { signal: abort.signal } as AdapterContext,
        `http://127.0.0.1:${(fixture.address() as AddressInfo).port}/v1`,
      );
      await started.promise;
      expect(offer).toMatchObject({
        session: {
          model: "gpt-live-1.1",
          store: false,
          client: { data_channel: { allowed_client_events: [], allowed_server_events: [] } },
          delegation: { type: "client" },
        },
        transport: { type: "webrtc", sdp: "offer" },
      });
      expect(session.answerSdp).toBe("answer");
      const events = session.events[Symbol.asyncIterator]();
      expect((await events.next()).value).toEqual({ type: "ready" });
      expect((await events.next()).value).toEqual({ type: "delegation", id: "d", offsetMs: 10 });
      session.respond("d", "Started", true);
      expect((await events.next()).value).toMatchObject({ role: "bot", text: "Okay" });
      expect((await events.next()).value).toMatchObject({ role: "user", text: "Actually" });
      expect((await events.next()).value).toEqual({ type: "ready" });
      session.respond("d", "Revised result");
      abort.abort();
      await session.close();
      expect(session.finalSeconds()).toBe(7);
      expect(commands).toEqual([
        ...(greeting
          ? [{ type: "session.commentary.append", delegation_id: null, content: greeting }]
          : []),
        { type: "session.thinking.append", delegation_id: "d", content: "Started" },
        { type: "session.commentary.append", delegation_id: "d", content: "Revised result" },
        { type: "session.close" },
      ]);
    } finally {
      abort.abort();
      for (const socket of control.clients) socket.terminate();
      control.close();
      fixture.closeAllConnections();
      await new Promise<void>((resolve) => fixture.close(() => resolve()));
    }
  },
);
