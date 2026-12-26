import { once } from "node:events";
import type { IncomingMessage } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { AdapterContext, RealtimeVoiceEvent } from "@rakazo/adapter-kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { realtimeUpgradeRefusal } from "../../../voice/realtime-ws.js";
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
  let rejectUpgrade: string | undefined;
  let stallUpgrade: string | undefined;
  let stalled: Array<{ destroy(): void }>;
  let setupError: string | number | undefined;
  let sockets: WebSocket[];
  let received: Record<string, unknown>[];
  let events: RealtimeVoiceEvent[];

  beforeEach(async () => {
    upgrades = [];
    sockets = [];
    received = [];
    events = [];
    rejectUpgrade = undefined;
    stallUpgrade = undefined;
    stalled = [];
    setupError = undefined;
    http = createServer();
    wss = new WebSocketServer({ noServer: true });
    http.on("upgrade", (request, socket, head) => {
      upgrades.push(request);
      if (rejectUpgrade) {
        socket.end(rejectUpgrade);
        return;
      }
      if (stallUpgrade) {
        // Headers only: the body never arrives.
        socket.write(stallUpgrade);
        stalled.push(socket);
        return;
      }
      wss.handleUpgrade(request, socket, head, (ws) => {
        sockets.push(ws);
        ws.on("message", (data) => {
          const event = JSON.parse(data.toString()) as Record<string, unknown>;
          received.push(event);
          if (event.type === "session.update") {
            ws.send(
              JSON.stringify(
                setupError
                  ? { type: "error", error: { code: setupError, message: "private details" } }
                  : { type: "session.updated", session: event.session },
              ),
            );
          }
        });
      });
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    url = `ws://127.0.0.1:${(http.address() as AddressInfo).port}/v1/realtime`;
  });

  afterEach(async () => {
    vi.useRealTimers();
    for (const socket of stalled) socket.destroy();
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    http.closeAllConnections();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  });

  function open(
    overrides: {
      voiceId?: string;
      screen?: boolean;
      signal?: AbortSignal;
      onCaption?: (speaker: string, text: string) => void;
    } = {},
  ) {
    return openOpenAIRealtimeSession(
      {
        apiKey: "sk-test",
        instructions: "Call the bank.",
        onCaption: overrides.onCaption,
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
      { ...context, signal: overrides.signal ?? context.signal },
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

  it("previews words without saving partial replies", async () => {
    const onCaption = vi.fn();
    const session = await open({ onCaption });
    const socket = sockets[0]!;
    for (const delta of ["one", " two"])
      socket.send(JSON.stringify({ type: "response.output_audio_transcript.delta", delta }));
    socket.send(
      JSON.stringify({ type: "response.output_audio_transcript.done", transcript: "one two." }),
    );
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(onCaption.mock.calls).toEqual([
      ["agent", "one"],
      ["agent", "one two"],
    ]);
    expect(events[0]).toMatchObject({ type: "transcript", text: "one two." });
    await session.close();
  });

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

  it("dispatches a complete screen call once before the response ends and defers the follow-up", async () => {
    const session = await open({ screen: true });
    const send = (event: object) => sockets[0]!.send(JSON.stringify(event));
    const item = {
      type: "function_call",
      call_id: "a",
      name: "screen",
      arguments: "{}",
      status: "completed",
    };
    send({ type: "response.created", response: { id: "turn" } });
    send({ type: "response.output_item.done", response_id: "old", item });
    send({
      type: "response.output_item.done",
      response_id: "turn",
      item: { ...item, status: "incomplete" },
    });
    send({ type: "response.output_item.done", response_id: "turn", item });
    await until(() => events.length > 0);
    expect(events).toMatchObject([{ type: "tool_call", callId: "a" }]);
    session.toolResult("a", "ok", true);
    session.appendAudio("marker");
    await nextMessage("input_audio_buffer.append");
    expect(received.some((e) => e.type === "response.create")).toBe(false);
    send({ type: "response.done", response: { id: "turn", status: "completed", output: [item] } });
    await nextMessage("response.create");
    expect(events).toHaveLength(1);
    await session.close();
  });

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
    const onCaption = vi.fn();
    const session = await open({ screen: true, onCaption });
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
    send("response.output_audio_transcript.delta", "old");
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
    send("response.output_audio_transcript.delta", "old");
    send("response.output_audio_transcript.delta", "new");
    send("response.output_audio.delta", "old");
    send("response.output_audio.delta", "new");
    await until(() => events.length >= 2);
    expect(events).toEqual([
      { type: "audio", payload: "old" },
      { type: "audio", payload: "new" },
    ]);
    expect(onCaption.mock.calls).toEqual([
      ["agent", "old"],
      ["agent", "new"],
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

  it("reports a close it asked for without an error", async () => {
    const session = await open();
    await session.close();
    await session.close();
    expect(events).toEqual([{ type: "closed" }]);
  });

  it.each([
    ["invalid_api_key", "VOICE_KEY_REJECTED"],
    [403, "VOICE_KEY_REJECTED"],
    ["insufficient_quota", "VOICE_OUT_OF_CREDIT"],
    ["server_error", "SERVICE_UNAVAILABLE"],
    ["invalid_request_error", "SERVICE_UNAVAILABLE"],
  ] as const)(
    "classifies a %s frame before setup without exposing provider text",
    async (code, expected) => {
      setupError = code;
      await expect(open()).rejects.toMatchObject({
        code: expected,
        message: expect.not.stringContaining("private details"),
      });
      expect(events).toEqual([]);
    },
  );

  it("skips a failed reply's tools and accepts the next turn until credit runs out", async () => {
    await open();
    const server = sockets[0]!;
    const failReply = (code: string) =>
      server.send(
        JSON.stringify({
          type: "response.done",
          response: {
            status: "failed",
            status_details: { error: { code } },
            output: [{ type: "function_call", call_id: "partial", name: "end_call" }],
          },
        }),
      );
    failReply("server_error");
    for (const status of ["cancelled", "incomplete"])
      server.send(
        JSON.stringify({
          type: "response.done",
          response: {
            status,
            output: [{ type: "function_call", call_id: status, name: "end_call" }],
          },
        }),
      );
    failReply("rate_limit_exceeded");
    server.send(JSON.stringify({ type: "response.output_audio.delta", delta: "AAEC" }));
    failReply("insufficient_quota");
    await until(() => events.some((event) => event.type === "closed"));
    expect(events).toEqual([
      { type: "audio", payload: "AAEC" },
      { type: "closed", error: expect.stringContaining("credit") },
    ]);
  });

  it.each([
    ["insufficient_quota", "refused"],
    ["rate_limit_exceeded", "rate_limited"],
  ])("classifies a 429 upgrade with %s", async (code, refusal) => {
    const body = JSON.stringify({ error: { code, message: "private details" } });
    rejectUpgrade = `HTTP/1.1 429 Too Many Requests\r\nContent-Length: ${body.length}\r\n\r\n${body}`;
    const failure = await open().catch((error: unknown) => error);
    expect(realtimeUpgradeRefusal(failure)).toBe(refusal);
    expect(failure).toMatchObject({ message: expect.not.stringContaining("private details") });
    if (refusal === "refused") expect(failure).toMatchObject({ code: "VOICE_OUT_OF_CREDIT" });
  });

  it.each(["307 Temporary Redirect\r\nLocation: /elsewhere", "200 OK"])(
    "treats a %s answer as a refused upgrade",
    async (status) => {
      rejectUpgrade = `HTTP/1.1 ${status}\r\nContent-Length: 0\r\n\r\n`;
      const failure = await open().catch((error: unknown) => error);
      expect(realtimeUpgradeRefusal(failure)).toBe("refused");
    },
  );

  it("keeps a 429 upgrade a refusal when its body stalls", async () => {
    stallUpgrade = "HTTP/1.1 429 Too Many Requests\r\nContent-Length: 100\r\n\r\n{";
    const failure = await open().catch((error: unknown) => error);
    expect(realtimeUpgradeRefusal(failure)).toBe("rate_limited");
  });

  it("stops waiting for a stalled 429 body when the call is stopped", async () => {
    // The body deadline never fires here, so only the stop can end the wait.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    stallUpgrade = "HTTP/1.1 429 Too Many Requests\r\nContent-Length: 100\r\n\r\n{";
    const stop = new AbortController();
    const listen = stop.signal.addEventListener.bind(stop.signal);
    // The second listener is the one the body read adds once the refusal's headers are in.
    const bodyRead = new Promise<void>((resolve) => {
      let listeners = 0;
      vi.spyOn(stop.signal, "addEventListener").mockImplementation((...args) => {
        listen(...args);
        if (++listeners === 2) resolve();
      });
    });
    const failure = open({ signal: stop.signal }).catch((error: unknown) => error);
    await bodyRead;
    stop.abort();
    expect(realtimeUpgradeRefusal(await failure)).toBe("rate_limited");
  });

  it("allows a reply race but closes a stalled session on response failure", async () => {
    const session = await open();
    const server = sockets[0]!;
    session.instruct("Hello");
    await nextMessage("response.create");
    server.send(
      JSON.stringify({
        type: "error",
        error: { code: "conversation_already_has_active_response" },
      }),
    );
    server.send(
      JSON.stringify({
        type: "error",
        error: { type: "invalid_request_error", code: "item_not_found" },
      }),
    );
    server.send(JSON.stringify({ type: "response.output_audio.delta", delta: "AAEC" }));
    server.send(
      JSON.stringify({
        type: "error",
        error: { code: "server_error", message: "private details" },
      }),
    );
    await until(() => events.some((event) => event.type === "closed"));
    expect(events).toEqual([
      { type: "audio", payload: "AAEC" },
      { type: "closed", error: expect.not.stringContaining("private details") },
    ]);
  });

  it("fails to open when the key is refused", async () => {
    rejectUpgrade = "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n";
    const failure = await open().catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: "VOICE_KEY_REJECTED" });
    expect(realtimeUpgradeRefusal(failure)).toBe("refused");
    expect(events).toEqual([]);
  });
});
