import { once } from "node:events";
import type { IncomingMessage } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { AdapterContext, RealtimeVoiceEvent } from "@rakazo/adapter-kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { OPENAI_REALTIME_MODEL, openOpenAIRealtimeSession } from "./openai-realtime.js";

const context = {
  operationId: "op",
  traceId: "trace",
  spaceId: "space",
  userId: "user",
  signal: new AbortController().signal,
} as AdapterContext;

describe("OpenAI realtime session", () => {
  let http: ReturnType<typeof createServer>;
  let wss: WebSocketServer;
  let url: string;
  let upgrades: IncomingMessage[];
  let rejectUpgrade: boolean;
  let sockets: WebSocket[];
  let received: Record<string, unknown>[];
  let events: RealtimeVoiceEvent[];

  beforeEach(async () => {
    upgrades = [];
    sockets = [];
    received = [];
    events = [];
    rejectUpgrade = false;
    http = createServer();
    wss = new WebSocketServer({ noServer: true });
    http.on("upgrade", (request, socket, head) => {
      upgrades.push(request);
      if (rejectUpgrade) {
        socket.end("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      wss.handleUpgrade(request, socket, head, (ws) => {
        sockets.push(ws);
        ws.on("message", (data) => {
          const event = JSON.parse(data.toString()) as Record<string, unknown>;
          received.push(event);
          if (event.type === "session.start") ws.send(JSON.stringify({ type: "session.started" }));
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

  function open(overrides: { voiceId?: string; screen?: boolean } = {}) {
    return openOpenAIRealtimeSession(
      {
        apiKey: "sk-test",
        instructions: "Call the bank.",
        voiceId: overrides.voiceId,
        language: "fr-FR",
        tools: [
          {
            name: overrides.screen ? "screen" : "end_call",
            description: "Hang up.",
            parameters: { type: "object", properties: {} },
          },
        ],
        onEvent: (event) => events.push(event),
      },
      context,
      { url },
    );
  }

  async function nextMessage(type: string) {
    while (!received.some((event) => event.type === type)) {
      await once(sockets[0]!, "message");
    }
    return received.find((event) => event.type === type)!;
  }

  async function until(predicate: () => boolean) {
    while (!predicate()) await new Promise((resolve) => setImmediate(resolve));
  }

  it("uses short pauses for live control and ignores late transcript deltas", async () => {
    const session = await open({ screen: true });
    expect(received[0]).toMatchObject({
      session: {
        reasoning: { effort: "minimal" },
        audio: {
          input: {
            transcription: { model: "gpt-realtime-whisper", language: "fr" },
            turn_detection: {
              type: "server_vad",
              silence_duration_ms: 220,
              create_response: false,
            },
          },
        },
      },
    });
    session.appendImage?.("/9j/test");
    expect(await nextMessage("conversation.item.create")).toMatchObject({
      item: {
        role: "user",
        content: [{ type: "input_image", image_url: "data:image/jpeg;base64,/9j/test" }],
      },
    });
    const backlog = vi
      .spyOn(WebSocket.prototype, "bufferedAmount", "get")
      .mockReturnValue(2_000_000);
    try {
      session.appendImage?.("/9j/dropped");
    } finally {
      backlog.mockRestore();
    }
    session.appendImage?.("/9j/next");
    const first = received[1]?.item as { id: string };
    expect(await nextMessage("conversation.item.delete")).toMatchObject({ item_id: first.id });
    expect(received.slice(1).map((event) => event.type)).toEqual([
      "conversation.item.create",
      "conversation.item.create",
      "conversation.item.delete",
    ]);
    const socket = sockets[0]!;
    socket.send(JSON.stringify({ type: "response.created", response: { id: "past" } }));
    socket.send(JSON.stringify({ type: "input_audio_buffer.speech_started", item_id: "new" }));
    socket.send(
      JSON.stringify({
        type: "response.done",
        response: {
          id: "past",
          status: "completed",
          output: [{ type: "function_call", name: "screen", call_id: "obsolete", arguments: "{}" }],
        },
      }),
    );
    for (const item_id of ["old", "new"])
      socket.send(
        JSON.stringify({
          type: "conversation.item.input_audio_transcription.delta",
          item_id,
          delta: item_id,
        }),
      );
    for (const item_id of ["old", "new"])
      socket.send(
        JSON.stringify({
          type: "conversation.item.input_audio_transcription.completed",
          item_id,
          transcript: item_id,
        }),
      );
    await until(() => events.length >= 4);
    expect(events).toEqual([
      { type: "speech_started", itemId: "new" },
      { type: "speech_partial", delta: "new" },
      { type: "transcript", speaker: "party", text: "old", itemId: "old" },
      { type: "transcript", speaker: "party", text: "new", itemId: "new", currentFinal: true },
    ]);
    await session.close();
  });

  it.each([true, false])(
    "waits for current audio and window in either order (view first: %s)",
    async (viewFirst) => {
      const session = await open({ screen: true });
      const socket = sockets[0]!;
      const send = (type: string, item_id: string) =>
        socket.send(JSON.stringify({ type, item_id }));
      send("input_audio_buffer.speech_started", "old");
      send("input_audio_buffer.speech_started", "current");
      send("input_audio_buffer.committed", "old");
      await until(() => events.length === 2);
      if (viewFirst) session.appendText?.("fresh", false);
      else send("input_audio_buffer.committed", "current");
      socket.send(
        JSON.stringify({
          type: "conversation.item.input_audio_transcription.delta",
          item_id: "current",
          delta: "question",
        }),
      );
      await until(() => events.length === 3);
      session.appendAudio("marker");
      await nextMessage("input_audio_buffer.append");
      expect(received.some((event) => event.type === "response.create")).toBe(false);
      if (viewFirst) send("input_audio_buffer.committed", "current");
      else session.appendText?.("fresh", false);
      await nextMessage("response.create");
      expect(
        received
          .slice(1)
          .map((event) => event.type)
          .filter((type) => type !== "input_audio_buffer.append"),
      ).toEqual(["conversation.item.create", "response.create"]);
      await session.close();
    },
  );

  it("requests one reply after all parallel screen results arrive", async () => {
    const session = await open({ screen: true });
    const socket = sockets[0]!;
    socket.send(JSON.stringify({ type: "response.created", response: { id: "turn" } }));
    socket.send(
      JSON.stringify({
        type: "response.done",
        response: {
          id: "turn",
          status: "completed",
          output: ["a", "b"].map((call_id) => ({ type: "function_call", name: "screen", call_id })),
        },
      }),
    );
    await until(() => events.length >= 2);
    session.toolResult("b", "ok", true);
    session.toolResult("a", "ok", true);
    await nextMessage("response.create");
    expect(received.slice(1).map((event) => event.type)).toEqual([
      "conversation.item.create",
      "conversation.item.create",
      "response.create",
    ]);
    const outputs = received.slice(1, 3).map(({ item }) => (item as { id: string }).id);
    expect(new Set(outputs).size).toBe(2);
    session.appendText?.("New window", false);
    await until(() => received.length >= 7);
    expect(received.slice(4, 6)).toEqual(
      outputs.map((item_id) => ({ type: "conversation.item.delete", item_id })),
    );
    expect(received[6]).toMatchObject({
      type: "conversation.item.create",
      item: { type: "message" },
    });
    await session.close();
  });

  it("cancels a pending creation before a quick correction and ignores its late reply", async () => {
    const session = await open({ screen: true });
    session.appendText?.("First", true);
    session.interrupt?.();
    session.appendText?.("Correction", true);
    await until(() => received.length >= 6);
    expect(received.slice(1).map((event) => event.type)).toEqual([
      "conversation.item.create",
      "response.create",
      "response.cancel",
      "conversation.item.create",
      "response.create",
    ]);
    for (const id of ["first", "correction"]) {
      sockets[0]!.send(JSON.stringify({ type: "response.created", response: { id } }));
      sockets[0]!.send(
        JSON.stringify({ type: "response.output_audio.delta", response_id: id, delta: id }),
      );
    }
    await until(() => events.length > 0);
    expect(events).toEqual([{ type: "audio", payload: "correction" }]);
    await session.close();
  });

  it("cancels an active reply before typed input and suppresses its late audio", async () => {
    const session = await open({ screen: true });
    const socket = sockets[0]!;
    const send = (type: string, id: string) =>
      socket.send(
        JSON.stringify({
          type,
          response: { id },
          response_id: type.endsWith("delta") ? id : undefined,
          delta: id,
        }),
      );
    send("response.created", "old");
    send("response.output_audio.delta", "old");
    await until(() => events.length === 1);
    session.interrupt?.();
    session.toolResult("interrupted", "obsolete view", true);
    expect(session.appendText?.("Replace", true)).toBe(true);
    await nextMessage("response.create");
    expect(received.slice(1).map((e) => e.type)).toEqual([
      "response.cancel",
      "conversation.item.create",
      "response.create",
    ]);
    send("response.created", "new");
    send("response.output_audio.delta", "old");
    send("response.output_audio.delta", "new");
    await until(() => events.length >= 2);
    expect(events).toEqual([
      { type: "audio", payload: "old" },
      { type: "audio", payload: "new" },
    ]);
    await session.close();
    expect(session.appendText?.("Late", true)).toBe(false);
  });

  it("configures a μ-law session with the tools and resolves once it is updated", async () => {
    const session = await open({ voiceId: "onyx" });
    expect(upgrades[0]!.url).toBe(`/v1/realtime?model=${OPENAI_REALTIME_MODEL}`);
    expect(upgrades[0]!.headers.authorization).toBe("Bearer sk-test");
    expect(received[0]).toEqual({
      type: "session.update",
      session: {
        type: "realtime",
        model: OPENAI_REALTIME_MODEL,
        instructions: "Call the bank.",
        output_modalities: ["audio"],
        audio: {
          input: {
            format: { type: "audio/pcmu" },
            transcription: { model: "gpt-4o-mini-transcribe", language: "fr" },
            turn_detection: {
              type: "semantic_vad",
              create_response: true,
              interrupt_response: true,
            },
          },
          output: { format: { type: "audio/pcmu" }, voice: "marin" },
        },
        tools: [
          {
            type: "function",
            name: "end_call",
            description: "Hang up.",
            parameters: { type: "object", properties: {} },
          },
        ],
        tool_choice: "auto",
      },
    });
    await session.close();
  });

  it("carries audio, speech, transcripts and tool calls, and reports the close once", async () => {
    const session = await open({ voiceId: "cedar" });
    expect(
      (received[0]!.session as { audio: { output: { voice: string } } }).audio.output.voice,
    ).toBe("cedar");
    const server = sockets[0]!;

    session.appendAudio("AAEC");
    expect(await nextMessage("input_audio_buffer.append")).toEqual({
      type: "input_audio_buffer.append",
      audio: "AAEC",
    });

    for (const event of [
      { type: "input_audio_buffer.speech_started", item_id: "caller", audio_start_ms: 120 },
      { type: "conversation.item.input_audio_transcription.completed", transcript: " " },
      {
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "caller",
        transcript: "Hello?",
      },
      { type: "response.created" },
      {
        type: "response.done",
        response: {
          status: "cancelled",
          output: [{ type: "function_call", call_id: "stopped", name: "screen", arguments: "{}" }],
        },
      },
      { type: "response.output_audio.delta", delta: "/w==" },
      { type: "response.output_audio_transcript.done", transcript: "Hi, I'm an AI." },
      {
        type: "response.done",
        response: {
          output: [
            { type: "message" },
            { type: "function_call", call_id: "call-1", name: "end_call", arguments: "{}" },
          ],
        },
      },
    ]) {
      server.send(JSON.stringify(event));
    }
    await until(() => events.some((event) => event.type === "tool_call"));
    expect(events).toEqual([
      { type: "speech_started", itemId: "caller", audioStartMs: 120 },
      { type: "transcript", speaker: "party", itemId: "caller", text: "Hello?" },
      { type: "audio", payload: "/w==" },
      { type: "transcript", speaker: "agent", text: "Hi, I'm an AI." },
      { type: "tool_call", callId: "call-1", name: "end_call", arguments: "{}" },
    ]);

    session.toolResult("call-1", "ok", true);
    await nextMessage("response.create");
    expect(received.slice(-2)).toEqual([
      {
        type: "conversation.item.create",
        item: { type: "function_call_output", call_id: "call-1", output: "ok" },
      },
      { type: "response.create" },
    ]);
    expect(received.some((event) => event.type === "response.cancel")).toBe(false);

    const finishing = session.finishInput?.();
    await nextMessage("input_audio_buffer.commit");
    server.send(
      JSON.stringify({
        type: "conversation.item.input_audio_transcription.completed",
        transcript: "Bye",
      }),
    );
    server.close(1011);
    await finishing;
    expect(events).toContainEqual({ type: "transcript", speaker: "party", text: "Bye" });
    await until(() => events.some((event) => event.type === "closed"));
    await session.close();
    expect(events.filter((event) => event.type === "closed")).toEqual([
      { type: "closed", error: "The voice service hung up (1011)." },
    ]);
  });

  it("keeps Live audio flowing, dispatches only the caller transcript through the offset and sends correlated updates", async () => {
    const session = await openOpenAIRealtimeSession(
      {
        apiKey: "fixture",
        model: "gpt-live-1.1",
        instructions: "Call ask_bot.",
        persona: { name: "Rae", instructions: "Use short sentences." },
        voiceId: "nova",
        audioFormat: "pcm16_24k",
        tools: [],
        onEvent: (event) => events.push(event),
      },
      context,
      { url },
    );
    expect(upgrades[0]?.url).not.toContain("?model");
    expect(received[0]).toMatchObject({
      type: "session.start",
      session: {
        model: "gpt-live-1.1",
        store: false,
        instructions: expect.stringMatching(/You are Rae.*Use short sentences\./s),
        delegation: { type: "client" },
        audio: { format: { rate: 24000, type: "audio/pcm" }, output: { voice: "marin" } },
      },
    });
    session.appendAudio("AQI=");
    expect(await nextMessage("session.input_audio.append")).toMatchObject({ audio: "AQI=" });
    const send = (frame: object) => sockets[0]!.send(JSON.stringify(frame));
    const delta = (id: string, delta: string, start: number, source = "input") =>
      send({
        type: `session.${source}_transcript.delta`,
        event_id: id,
        delta,
        start_ms: start,
        end_ms: start + 5,
      });
    const handoff = (id: string, offset: number) =>
      send({
        type: "session.delegation.created",
        delegation: { id, target: "client" },
        offset_ms: offset,
      });
    delta("a", "Check", 0);
    delta("a", "Check", 0);
    delta("b", "Sure", 3, "output");
    delta("c", " trains", 5);
    delta("d", "Tomorrow", 12);
    handoff("one", 10);
    handoff("one", 17);
    handoff("two", 17);
    send({ type: "session.output_audio.delta", delta: "AQI=" });
    handoff("empty", 18);
    delta("e", "Goodbye", 19);
    send({ type: "session.output_audio.delta", delta: "AwQ=" });
    await nextMessage("session.commentary.append");
    expect(
      events
        .filter((e) => e.type === "tool_call")
        .map((e) => [e.callId, JSON.parse(e.arguments).request]),
    ).toEqual([
      ["one", "Check trains"],
      ["two", "Tomorrow"],
    ]);
    expect(events).toContainEqual({ type: "audio", payload: "AQI=" });
    expect(received.at(-1)).toMatchObject({ delegation_id: "empty" });
    await vi.waitFor(() => expect(events).toContainEqual({ type: "audio", payload: "AwQ=" }));
    session.flushTranscript?.();
    expect(events.at(-1)).toEqual({ type: "transcript", speaker: "party", text: "Goodbye" });
    session.progress?.("two", "working", true);
    session.progress?.("two", "approval", false);
    const result = "🚂".repeat(190);
    session.toolResult("two", result, true);
    await session.close();
    expect(events.filter((e) => e.type === "transcript" && e.text === "Goodbye")).toHaveLength(1);
    const updates = received.filter((e) => e.delegation_id === "two");
    expect(updates.slice(0, 2)).toMatchObject([
      { type: "session.thinking.append", content: "working" },
      { type: "session.commentary.append", content: "approval" },
    ]);
    expect(
      updates
        .slice(2)
        .map((e) => e.content)
        .join(""),
    ).toBe(result);
    expect(updates.every((e) => Buffer.byteLength(String(e.content)) <= 450)).toBe(true);
    expect(received.at(-1)?.type).toBe("session.close");
  });

  it("reports a close it asked for without an error", async () => {
    const session = await open();
    await session.close();
    await session.close();
    expect(events).toEqual([{ type: "closed" }]);
  });

  it("fails to open when the key is refused", async () => {
    rejectUpgrade = true;
    await expect(open()).rejects.toThrow();
    expect(events).toEqual([]);
  });
});
