import { once } from "node:events";
import type { IncomingMessage } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { AdapterContext, RealtimeVoiceEvent } from "@rakazo/adapter-kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { WebSocketServer } from "ws";
import { GOOGLE_REALTIME_MODEL, openGoogleRealtimeSession } from "./google-realtime.js";

const context = {
  operationId: "op",
  traceId: "trace",
  spaceId: "space",
  userId: "user",
  signal: new AbortController().signal,
} as AdapterContext;

describe("Google Gemini realtime session", () => {
  let http: ReturnType<typeof createServer>;
  let wss: WebSocketServer;
  let url: string;
  let setupError: number | undefined;
  let upgrades: IncomingMessage[];
  let sockets: WebSocket[];
  let received: Record<string, unknown>[];
  let events: RealtimeVoiceEvent[];

  beforeEach(async () => {
    setupError = undefined;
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
          if (event.event_type === "interaction.create")
            ws.send(JSON.stringify({ event_type: "interaction.created" }));
          if ("setup" in event) {
            // Gemini Live delivers UTF-8 JSON payloads in binary WebSocket frames.
            const reply = setupError ? { error: { code: setupError } } : { setupComplete: {} };
            ws.send(Buffer.from(JSON.stringify(reply)));
          }
        });
      });
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    url = `ws://127.0.0.1:${(http.address() as AddressInfo).port}/ws`;
  });

  afterEach(async () => {
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    http.closeAllConnections();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  });

  it("keeps an open session through a minor error but ends it on a refused key", async () => {
    await openGoogleRealtimeSession(
      {
        apiKey: "gemini-test",
        instructions: "Be concise.",
        tools: [],
        onEvent: (event) => events.push(event),
      },
      context,
      { url },
    );
    sockets[0]!.send(JSON.stringify({ error: { code: 400, status: "INVALID_ARGUMENT" } }));
    sockets[0]!.send(JSON.stringify({ error: { status: 7 } }));
    sockets[0]!.send(JSON.stringify({ serverContent: { inputTranscription: { text: "Hello" } } }));
    sockets[0]!.send(JSON.stringify({ serverContent: { turnComplete: true } }));
    await vi.waitFor(() =>
      expect(events).toContainEqual({ type: "transcript", speaker: "party", text: "Hello" }),
    );
    expect(events.some((event) => event.type === "closed")).toBe(false);
    sockets[0]!.send(JSON.stringify({ error: { status: "PERMISSION_DENIED" } }));
    await vi.waitFor(() =>
      expect(events).toContainEqual({ type: "closed", error: expect.any(String) }),
    );
  });

  it("routes duplex audio, overlapping captions and a tool result independently", async () => {
    const captions = vi.fn();
    const session = await openGoogleRealtimeSession(
      {
        apiKey: "test",
        model: "gemini-live-duplex-1",
        audioFormat: "pcm16_24k",
        instructions: "",
        initialHistory: "Earlier chat",
        delegation: { instructions: "", context: "It is Tuesday." },
        tools: [{ name: "ask_bot", description: "Look up", parameters: {} }],
        onCaption: captions,
        onEvent: (e) => events.push(e),
      },
      context,
      { url },
    );
    expect(received[0]).toMatchObject({
      event_type: "interaction.create",
      store: false,
      input: "It is Tuesday.\n\nEarlier chat",
      input_mode: "silent",
    });
    const send = (event_type: string, data: object) =>
      sockets[0]!.send(JSON.stringify({ event_type, ...data }));
    send("output.audio.append", { data: "AAAA" });
    send("output.audio.append", { data: "AQI=" });
    for (const source of ["user", "model"]) {
      send("output.transcript.start", { source, transcript_id: source });
      send("output.transcript.delta", {
        transcript_id: source,
        text: "draft",
        transcription_type: "interim",
      });
      send("output.transcript.delta", {
        transcript_id: source,
        text: source,
        transcription_type: "final",
      });
    }
    send("function_call", { name: "ask_bot", call_id: "one", arguments: { request: "lookup" } });
    await vi.waitFor(() => expect(events).toHaveLength(3));
    expect(captions.mock.calls).toEqual([
      ["party", "draft"],
      ["party", "user"],
      ["agent", "draft"],
      ["agent", "model"],
    ]);
    expect(events).toMatchObject([
      { type: "audio", payload: "AQI=" },
      { type: "transcript", speaker: "party", text: "user" },
      { type: "tool_call", callId: "one" },
    ]);
    session.toolResult("one", "done", true);
    await vi.waitFor(() =>
      expect(received).toContainEqual(
        expect.objectContaining({
          event_type: "function_result",
          call_id: "one",
          result: { output: "done" },
        }),
      ),
    );
    await session.close();
    expect(events[3]).toMatchObject({ type: "transcript", speaker: "agent", text: "model" });
  });

  it.each([
    [403, "VoiceAccountError"],
    [429, "VoiceProviderRefusedError"],
    [503, "VoiceProviderUnavailableError"],
  ] as const)("preserves setup rejection %i for call routing", async (code, name) => {
    setupError = code;
    await expect(
      openGoogleRealtimeSession(
        { apiKey: "test", instructions: "", tools: [], onEvent: (event) => events.push(event) },
        context,
        { url },
      ),
    ).rejects.toMatchObject({ name });
    expect(events).toEqual([]);
  });

  it("finishes silent history before microphone input without completing later background turns", async () => {
    const session = await openGoogleRealtimeSession(
      {
        apiKey: "test",
        instructions: "",
        initialHistory: "Earlier chat",
        tools: [],
        onEvent: (event) => events.push(event),
      },
      context,
      { url },
    );
    expect(session.historySeeded).toBe(true);
    session.appendAudio("AAAA");
    session.appendText?.("Update", false);
    await vi.waitFor(() => expect(received).toHaveLength(4));
    expect(received).toMatchObject([
      { setup: { historyConfig: { initialHistoryInClientContent: true } } },
      {
        clientContent: {
          turns: [{ role: "user", parts: [{ text: "Earlier chat" }] }],
          turnComplete: true,
        },
      },
      { realtimeInput: { mediaChunks: expect.any(Array) } },
      { clientContent: { turnComplete: false } },
    ]);
    await session.close();
  });

  it("ignores replies and tool calls triggered by history until the caller speaks", async () => {
    const captions = vi.fn();
    const session = await openGoogleRealtimeSession(
      {
        apiKey: "test",
        instructions: "",
        initialHistory: "Earlier chat",
        tools: [{ name: "ask_bot", description: "Ask", parameters: {} }],
        onCaption: captions,
        onEvent: (event) => events.push(event),
      },
      context,
      { url },
    );
    const send = (event: object) => sockets[0]!.send(JSON.stringify(event));
    const audio = { parts: [{ inlineData: { data: "AAAAAA==", mimeType: "audio/pcm" } }] };
    session.appendAudio("AAAA");
    send({
      serverContent: {
        modelTurn: audio,
        outputTranscription: { text: "Early" },
        turnComplete: true,
      },
    });
    send({ toolCall: { functionCalls: [{ id: "early", name: "ask_bot" }] } });
    send({ serverContent: { inputTranscription: { text: "Hello" } } });
    send({
      serverContent: { modelTurn: audio, outputTranscription: { text: "Hi" }, turnComplete: true },
    });
    await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ text: "Hi" }));
    expect(captions.mock.calls).toEqual([
      ["party", "Hello"],
      ["agent", "Hi"],
    ]);
    expect(events).toMatchObject([
      { type: "transcript", speaker: "party", text: "Hello" },
      { type: "audio" },
      { type: "transcript", speaker: "agent", text: "Hi" },
    ]);
    await session.close();
  });

  it("starts one screen turn when a transcript follows an interruption", async () => {
    const session = await openGoogleRealtimeSession(
      {
        apiKey: "test",
        instructions: "Guide the caller.",
        tools: [
          { name: "screen", description: "Guide", parameters: { type: "object", properties: {} } },
        ],
        onEvent: (event) => events.push(event),
      },
      context,
      { url },
    );
    for (const serverContent of [
      { interrupted: true },
      { inputTranscription: { text: "Hello" } },
      { turnComplete: true },
    ]) {
      sockets[0]!.send(JSON.stringify({ serverContent }));
    }
    while (!events.some((e) => e.type === "transcript"))
      await new Promise((resolve) => setImmediate(resolve));
    expect(events.filter((e) => e.type === "speech_started")).toHaveLength(1);
    expect(events.find((e) => e.type === "transcript")).toEqual({
      type: "transcript",
      speaker: "party",
      text: "Hello",
    });
    sockets[0]!.send(
      JSON.stringify({
        toolCall: { functionCalls: [{ id: "read", name: "screen", args: { kind: "observe" } }] },
      }),
    );
    while (!events.some((e) => e.type === "tool_call"))
      await new Promise((resolve) => setImmediate(resolve));
    expect(events.at(-1)).toMatchObject({ type: "tool_call", currentResponse: true });
    const read = events.find((event) => event.type === "tool_call");
    expect(read?.signal?.aborted).toBe(false);
    sockets[0]!.send(JSON.stringify({ toolCallCancellation: { ids: ["read"] } }));
    await new Promise<void>((resolve) =>
      read?.signal?.addEventListener("abort", () => resolve(), { once: true }),
    );
    session.interrupt?.();
    sockets[0]!.send(
      JSON.stringify({
        toolCall: {
          functionCalls: [
            { id: "late-read", name: "screen", args: { kind: "observe" } },
            { id: "late-end", name: "end_call", args: {} },
          ],
        },
      }),
    );
    const reply = {
      modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm", data: "AAAAAA==" } }] },
    };
    const send = (serverContent: object) => sockets[0]!.send(JSON.stringify({ serverContent }));
    send(reply);
    session.appendText?.("Updated view", false);
    send(reply);
    send({ turnComplete: true });
    send({ inputTranscription: { text: "New turn" } });
    while (!events.some((e) => e.type === "speech_partial" && e.delta === "New turn"))
      await new Promise((resolve) => setImmediate(resolve));
    expect(events.filter((e) => e.type === "tool_call")).toEqual([
      expect.objectContaining({ callId: "read" }),
    ]);
    expect(events.some((e) => e.type === "audio")).toBe(false);
    session.appendText?.("Correction", true);
    send(reply);
    while (!events.some((e) => e.type === "audio"))
      await new Promise((resolve) => setImmediate(resolve));
    await session.close();
  });

  it("sends setup, resamples 24 kHz audio to 16 kHz, and maps transcripts, barge-in, and tool calls", async () => {
    const session = await openGoogleRealtimeSession(
      {
        apiKey: "gemini-test",
        instructions: "Be concise.",
        voiceId: "Puck",
        audioFormat: "pcm16_24k",
        tools: [
          {
            name: "ask_bot",
            description: "Ask the bot.",
            parameters: { type: "object", properties: { request: { type: "string" } } },
          },
        ],
        onEvent: (event) => events.push(event),
      },
      context,
      { url },
    );

    expect(upgrades[0]!.headers["x-goog-api-key"]).toBe("gemini-test");
    expect(received[0]).toEqual({
      setup: {
        model: GOOGLE_REALTIME_MODEL,
        realtimeInputConfig: { automaticActivityDetection: { silenceDurationMs: 350 } },
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Puck" } } },
        },
        systemInstruction: { parts: [{ text: "Be concise." }] },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        tools: [
          {
            functionDeclarations: [
              {
                name: "ask_bot",
                description: "Ask the bot.",
                parameters: { type: "object", properties: { request: { type: "string" } } },
              },
            ],
          },
        ],
      },
    });

    // 6 samples at 24 kHz -> 4 samples at 16 kHz (8 bytes).
    const pcm24k = Buffer.alloc(12);
    session.appendAudio(pcm24k.toString("base64"));
    while (!received.some((m) => "realtimeInput" in m)) {
      await once(sockets[0]!, "message");
    }
    const audioMsg = received[1] as {
      realtimeInput: { mediaChunks: { mimeType: string; data: string }[] };
    };
    expect(audioMsg.realtimeInput.mediaChunks[0]!.mimeType).toBe("audio/pcm;rate=16000");
    expect(Buffer.from(audioMsg.realtimeInput.mediaChunks[0]!.data, "base64").byteLength).toBe(8);

    sockets[0]!.send(
      Buffer.from(
        JSON.stringify({
          serverContent: { inputTranscription: { text: "Check my calendar" } },
        }),
      ),
    );
    sockets[0]!.send(
      Buffer.from(
        JSON.stringify({
          toolCall: {
            functionCalls: [{ id: "tc-1", name: "ask_bot", args: { request: "calendar" } }],
          },
        }),
      ),
    );
    while (events.length < 2) await new Promise((resolve) => setImmediate(resolve));
    expect(events).toEqual([
      { type: "transcript", speaker: "party", text: "Check my calendar" },
      { type: "tool_call", callId: "tc-1", name: "ask_bot", arguments: '{"request":"calendar"}' },
    ]);

    session.toolResult("tc-1", "You are free at 3pm.", true);
    while (!received.some((m) => "toolResponse" in m)) {
      await once(sockets[0]!, "message");
    }
    expect(received[2]).toEqual({
      toolResponse: {
        functionResponses: [
          { id: "tc-1", name: "ask_bot", response: { output: "You are free at 3pm." } },
        ],
      },
    });

    sockets[0]!.send(
      JSON.stringify({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "AAAA" } }],
          },
          turnComplete: true,
        },
      }),
    );
    sockets[0]!.send(
      Buffer.from(
        JSON.stringify({
          serverContent: {
            modelTurn: {
              parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "CCCC" } }],
            },
            outputTranscription: { text: "You are free at 3pm." },
          },
        }),
      ),
    );
    sockets[0]!.send(Buffer.from(JSON.stringify({ serverContent: { interrupted: true } })));
    while (events.length < 6) await new Promise((resolve) => setImmediate(resolve));
    expect(events.slice(2)).toEqual([
      { type: "audio", payload: "AAAA", itemId: "0" },
      { type: "audio", payload: "CCCC", itemId: "1" },
      { type: "speech_started" },
      { type: "transcript", speaker: "agent", itemId: "1", text: "You are free at 3pm." },
    ]);

    const finishing = session.finishInput?.();
    await once(sockets[0]!, "message");
    expect(received.at(-1)).toEqual({ realtimeInput: { audioStreamEnd: true } });
    sockets[0]!.send(JSON.stringify({ serverContent: { inputTranscription: { text: "Bye" } } }));
    sockets[0]!.close();
    await finishing;
    expect(events).toContainEqual({ type: "transcript", speaker: "party", text: "Bye" });
    await session.close();
  });

  it.each(["gemini-4-live", "gemini-3.8-live"] as const)(
    "opens %s on BidiGenerateContent and sends microphone audio in realtimeInput.audio",
    async (model) => {
      const session = await openGoogleRealtimeSession(
        {
          apiKey: "test",
          model,
          audioFormat: "pcm16_24k",
          instructions: "Be concise.",
          tools: [],
          onEvent: (event) => events.push(event),
        },
        context,
        { url },
      );
      expect(received[0]).toMatchObject({ setup: { model: `models/${model}` } });
      session.appendAudio(Buffer.alloc(12).toString("base64"));
      while (!received.some((message) => "realtimeInput" in message)) {
        await once(sockets[0]!, "message");
      }
      expect(received[1]).toEqual({
        realtimeInput: {
          audio: {
            mimeType: "audio/pcm;rate=16000",
            data: expect.any(String),
          },
        },
      });
      expect(session.liveUsage).toEqual(expect.any(Function));
      await session.close();
    },
  );
});
