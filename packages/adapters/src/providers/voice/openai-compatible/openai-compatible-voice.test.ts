import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { ConnectionSetupError } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { PRIVATE_MODEL_ENDPOINT_MESSAGE } from "../../../models/endpoints/openai-compatible-url.js";
import { createVoiceProvider } from "../../../voice/voice-factory.js";
import {
  DEFAULT_COMPATIBLE_STT_MODEL,
  DEFAULT_COMPATIBLE_TTS_MODEL,
  kokoroLangCode,
  OpenAiCompatibleVoiceProvider,
  openAiCompatibleVoiceServer,
  parseCompatibleVoiceList,
  parseOpenAiCompatibleVoiceSecret,
  serializeOpenAiCompatibleVoiceSecret,
  suggestedVoices,
} from "./openai-compatible-voice.js";
import { streamPcm } from "./streaming-speech.js";

/** Fixtures save as the deployment owner, who may use local speech servers. */
const serializeAsOwner = (
  input: Parameters<typeof serializeOpenAiCompatibleVoiceSecret>[0],
  previous?: string,
) => serializeOpenAiCompatibleVoiceSecret(input, previous, { allowPrivate: true });

const ctx = {
  operationId: "voice",
  traceId: "voice",
  spaceId: "w",
  userId: "u",
  signal: new AbortController().signal,
};

const keyless = serializeAsOwner({ baseUrl: "http://100.64.0.10:8810" });
const keyed = serializeAsOwner({
  baseUrl: "http://192.168.1.20:8880/v1",
  apiKey: "local-test-key",
  ttsModel: "kokoro",
  sttModel: "whisper-1",
});

function provider(fetchMock: ReturnType<typeof vi.fn>) {
  return new OpenAiCompatibleVoiceProvider({
    fetch: fetchMock as unknown as typeof fetch,
    allowPrivateEndpoint: true,
  });
}

function calledUrl(fetchMock: ReturnType<typeof vi.fn>, call = 0) {
  return String(fetchMock.mock.calls[call]?.[0]);
}

function calledInit(fetchMock: ReturnType<typeof vi.fn>, call = 0) {
  return fetchMock.mock.calls[call]?.[1] as RequestInit;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

it("keeps clip servers turn-based and rechecks private access before opening a live socket", async () => {
  expect(new OpenAiCompatibleVoiceProvider().openRealtimeSession).toBeUndefined();
  const live = new OpenAiCompatibleVoiceProvider({ realtimeModel: "local-live" });
  await expect(
    live.openStreamingSession({ apiKey: keyed, voiceId: "local", onEvent: vi.fn() }, ctx),
  ).rejects.toThrow(PRIVATE_MODEL_ENDPOINT_MESSAGE);
  await expect(
    live.openRealtimeSession!(
      { apiKey: keyed, instructions: "", tools: [], onEvent: vi.fn() },
      ctx,
    ),
  ).rejects.toThrow(PRIVATE_MODEL_ENDPOINT_MESSAGE);
});

it("confirms bot voice overrides against the model that will speak", async () => {
  const live = new OpenAiCompatibleVoiceProvider({
    allowPrivateEndpoint: true,
    realtimeModel: "local/live",
    fetch: async (input) => {
      const model = new URL(String(input)).searchParams.get("model");
      return Response.json({ voices: [model === "local/live" ? "live-only" : "clip-only"] });
    },
  });
  const ids = async (realtime: boolean) =>
    (await live.listVoices(keyed, ctx, { realtime, confirmedOnly: true })).map((voice) => voice.id);
  expect(await ids(false)).toEqual(["clip-only"]);
  expect(await ids(true)).toEqual(["live-only"]);
});

it("cancels a pending speech body read on interruption and rejects partial samples", async () => {
  const cancelled = vi.fn();
  const source = new ReadableStream<Uint8Array>({ cancel: cancelled });
  const emit = vi.fn();
  const turn = new AbortController();
  const speaking = streamPcm(new Response(source), turn.signal, emit);
  turn.abort();
  await expect(speaking).rejects.toMatchObject({ name: "AbortError" });
  expect(cancelled).toHaveBeenCalledOnce();
  await expect(
    streamPcm(new Response(Uint8Array.of(1)), new AbortController().signal, emit),
  ).rejects.toThrow("Incomplete voice audio");
  expect(emit).not.toHaveBeenCalled();
});

it("waits for each audio write and can interrupt a stalled client", async () => {
  const pcm = Buffer.alloc(600 * 1024, 42);
  const first = deferred<void>();
  const drain = deferred<void>();
  const frames: Buffer[] = [];
  const speaking = streamPcm(new Response(pcm), ctx.signal, async (payload) => {
    frames.push(Buffer.from(payload, "base64"));
    first.resolve();
    await drain.promise;
  });
  await first.promise;
  expect(frames).toHaveLength(1);
  drain.resolve();
  await speaking;
  expect(Buffer.concat(frames).equals(pcm)).toBe(true);

  const turn = new AbortController();
  const stalled = deferred<void>();
  const started = deferred<void>();
  const write = vi.fn(() => {
    started.resolve();
    return stalled.promise;
  });
  const interrupted = streamPcm(new Response(pcm), turn.signal, write);
  await started.promise;
  turn.abort();
  await expect(interrupted).rejects.toMatchObject({ name: "AbortError" });
  stalled.resolve();
  expect(write).toHaveBeenCalledOnce();
});

it("streams independent recognition and speech without forwarding a conversation or tools", async () => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  try {
    const apiKey = serializeAsOwner({
      baseUrl: "http://127.0.0.1:8400/speech/v1",
      apiKey: "test-synthesis-key",
      sttBaseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/listen/v1`,
      sttApiKey: "test-recognition-key",
      ttsModel: "local-tts",
      sttModel: "local-asr",
      transcriptionVocabulary: "Acme, Xyla",
    });
    const received: unknown[] = [];
    server.on("connection", (socket, request) => {
      received.push(request.url, request.headers.authorization);
      socket.on("message", (raw) => {
        const event = JSON.parse(raw.toString());
        received.push(event);
        const emit = (data: unknown) => socket.send(JSON.stringify(data));
        if (event.type === "session.update") emit({ type: "session.updated" });
        if (event.type !== "input_audio_buffer.append") return;
        emit({ type: "input_audio_buffer.speech_started", item_id: "a" });
        emit({ type: "input_audio_buffer.committed", item_id: "a" });
        emit({ type: "input_audio_buffer.speech_started", item_id: "b" });
        emit({ type: "input_audio_buffer.committed", item_id: "b" });
        // A transcription service cannot invoke application tools or supply an answer.
        emit({
          type: "response.done",
          response: {
            output: [
              { type: "function_call", name: "ask_bot", call_id: "unsafe", arguments: "{}" },
            ],
          },
        });
        emit({ type: "response.output_audio.delta", delta: "AQI=" });
        const type = "conversation.item.input_audio_transcription.completed";
        emit({ type, item_id: "b", transcript: "second" });
        emit({ type, item_id: "a", transcript: " first " });
        emit({ type, item_id: "a", transcript: "duplicate" });
        emit({ type: "input_audio_buffer.speech_started", item_id: "c" });
        emit({ type: "input_audio_buffer.committed", item_id: "c" });
        emit({ type: "input_audio_buffer.speech_started", item_id: "d" });
        emit({ type, item_id: "c", transcript: "late" });
        emit({ type: "input_audio_buffer.committed", item_id: "d" });
        emit({ type, item_id: "d", transcript: "  " });
      });
    });
    const body = new TransformStream<Uint8Array, Uint8Array>();
    const writer = body.writable.getWriter();
    const fetch = vi.fn(
      async (_url: RequestInfo | URL, _options?: RequestInit) =>
        new Response(body.readable, { headers: { "content-type": "audio/pcm" } }),
    );
    const live = new OpenAiCompatibleVoiceProvider({ allowPrivateEndpoint: true, fetch });
    const events: string[] = [];
    const receivedFinals = deferred<void>();
    const firstAudio = deferred<void>();
    const session = await live.openStreamingSession(
      {
        apiKey,
        voiceId: "local-voice",
        language: "en-US",
        onEvent(event) {
          events.push(event.type === "transcript" ? event.text : event.type);
          if (event.type === "transcription_idle" && events.includes("late"))
            receivedFinals.resolve();
        },
      },
      ctx,
    );
    session.appendAudio("AQI=");
    await receivedFinals.promise;
    expect(events).toEqual([
      "speech_started",
      "speech_started",
      "first",
      "second",
      "transcription_idle",
      "speech_started",
      "speech_started",
      "late",
      "transcription_idle",
    ]);
    expect(received).toEqual([
      "/listen/v1/realtime?intent=transcription",
      "Bearer test-recognition-key",
      {
        type: "session.update",
        session: {
          type: "transcription",
          audio: {
            input: {
              format: { type: "audio/pcm", rate: 24000 },
              transcription: { model: "local-asr", language: "en", prompt: "Acme, Xyla" },
              turn_detection: { type: "server_vad" },
            },
          },
        },
      },
      { type: "input_audio_buffer.append", audio: "AQI=" },
    ]);
    const speaking = session.speak("Hello.", new AbortController().signal, async (payload) => {
      events.push(payload);
      firstAudio.resolve();
    });
    await writer.write(Uint8Array.of(1, 2, 3));
    await firstAudio.promise;
    expect(events.at(-1)).toBe("AQI=");
    await writer.write(Uint8Array.of(4));
    await writer.close();
    await speaking;
    expect(events.at(-1)).toBe("AwQ=");
    const [url, options] = fetch.mock.calls[0]!;
    expect(String(url)).toBe("http://127.0.0.1:8400/speech/v1/audio/speech");
    expect(new Headers(options?.headers).get("authorization")).toBe("Bearer test-synthesis-key");
    expect(JSON.parse(String(options?.body))).toEqual({
      model: "local-tts",
      input: "Hello.",
      voice: "local-voice",
      response_format: "pcm",
    });
    await session.close();
  } finally {
    for (const socket of server.clients) socket.terminate();
    server.close();
  }
});

it("streams audio through the main server with its own key and custom voice", async () => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  try {
    const apiKey = serializeAsOwner({
      baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/speech/v1/`,
      apiKey: "test-live-key",
      sttBaseUrl: "https://other.example.test/v1",
      sttApiKey: "test-recognition-key",
      sttModel: "local-asr",
    });
    let path: string | undefined;
    let authorization: string | undefined;
    const received: unknown[] = [];
    server.on("connection", (socket, request) => {
      path = request.url;
      authorization = request.headers.authorization;
      socket.on("message", (raw) => {
        const event = JSON.parse(raw.toString());
        received.push(event);
        if (event.type === "session.update")
          socket.send(JSON.stringify({ type: "session.updated" }));
        if (event.type === "input_audio_buffer.append")
          socket.send(JSON.stringify({ type: "response.output_audio.delta", delta: "AwQ=" }));
      });
    });
    const provider = createVoiceProvider("openai-compatible", {
      allowPrivateEndpoint: true,
      realtimeModel: "local/live",
    });
    const audio = deferred<string>();
    const session = await provider.openRealtimeSession!(
      {
        apiKey,
        voiceId: "custom-voice",
        audioFormat: "pcm16_24k",
        instructions: "Answer briefly.",
        tools: [],
        onEvent: (event) => {
          if (event.type === "audio") audio.resolve(event.payload);
        },
      },
      ctx,
    );
    session.appendAudio("AQI=");
    expect(await audio.promise).toBe("AwQ=");
    await session.close();
    expect(path).toBe("/speech/v1/realtime?model=local%2Flive");
    expect(authorization).toBe("Bearer test-live-key");
    expect(received[0]).toMatchObject({
      type: "session.update",
      session: {
        model: "local/live",
        audio: {
          input: { transcription: { model: "local-asr" }, turn_detection: { type: "server_vad" } },
          output: { voice: "custom-voice", format: { type: "audio/pcm", rate: 24000 } },
        },
      },
    });
    expect(received[1]).toEqual({ type: "input_audio_buffer.append", audio: "AQI=" });
  } finally {
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe("serializeOpenAiCompatibleVoiceSecret", () => {
  it("identifies rejected transcription addresses", () => {
    expect(() =>
      serializeAsOwner({
        baseUrl: "http://127.0.0.1:8810",
        sttBaseUrl: "ftp://speech.example.com",
      }),
    ).toThrow(/^Transcription server URL:/);
    expect(() =>
      serializeAsOwner({
        baseUrl: "http://127.0.0.1:8810",
        sttBaseUrl: "http://speech.example.com",
        sttApiKey: "test-key",
      }),
    ).toThrow(/^Transcription server URL:.*HTTPS/);
  });

  it("raises what is wrong with the form as a setup error", () => {
    for (const input of [
      { baseUrl: "not a url" },
      { baseUrl: "http://127.0.0.1:8810", sttBaseUrl: "ftp://speech.example.com" },
      { baseUrl: "http://127.0.0.1:8810", apiKey: "abc\r\nx-injected: 1" },
      { baseUrl: "http://127.0.0.1:8810", ttsModel: "not a model id" },
    ]) {
      expect(() => serializeAsOwner(input)).toThrow(ConnectionSetupError);
    }
  });

  it("refuses a private speech server unless private endpoints are allowed", async () => {
    expect(() =>
      serializeOpenAiCompatibleVoiceSecret({ baseUrl: "http://192.168.1.20:8880" }),
    ).toThrow(PRIVATE_MODEL_ENDPOINT_MESSAGE);
    const fetchMock = vi.fn();
    const denied = new OpenAiCompatibleVoiceProvider({
      fetch: fetchMock as unknown as typeof fetch,
    });
    await expect(
      denied.synthesize({ text: "hi", voiceId: "af_heart", apiKey: keyed }, ctx),
    ).rejects.toThrow(PRIVATE_MODEL_ENDPOINT_MESSAGE);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("adds /v1 and fills the Kokoro and Whisper model defaults", () => {
    expect(parseOpenAiCompatibleVoiceSecret(keyless)).toEqual({
      kind: "openai_compatible",
      baseUrl: "http://100.64.0.10:8810/v1",
      ttsModel: DEFAULT_COMPATIBLE_TTS_MODEL,
      sttModel: DEFAULT_COMPATIBLE_STT_MODEL,
    });
    expect(openAiCompatibleVoiceServer(keyed)).toEqual({
      endpoint: "http://192.168.1.20:8880/v1",
      sttEndpoint: "",
      ttsModel: "kokoro",
      sttModel: "whisper-1",
    });
  });

  it("blocks public hosts, metadata hosts, and cleartext keys to public servers", () => {
    vi.stubEnv("RAKAZO_OPENAI_COMPAT_ALLOW_PUBLIC", "0");
    expect(() => serializeAsOwner({ baseUrl: "https://speech.example.com" })).toThrow(
      /Public model endpoints are disabled/,
    );
    expect(() => serializeAsOwner({ baseUrl: "http://169.254.169.254" })).toThrow(/blocked/);
    vi.stubEnv("RAKAZO_OPENAI_COMPAT_ALLOW_PUBLIC", "1");
    expect(() =>
      serializeAsOwner({
        baseUrl: "http://speech.example.com",
        apiKey: "local-test-key",
      }),
    ).toThrow(/must use HTTPS/);
  });

  it("rejects model ids that are not plain identifiers", () => {
    expect(() =>
      serializeAsOwner({
        baseUrl: "http://127.0.0.1:8810",
        ttsModel: "kokoro\nx-injected: 1",
      }),
    ).toThrow(/Speech model id is not valid/);
  });

  it("keeps the saved key and models on reconnect to the same server only", () => {
    const again = parseOpenAiCompatibleVoiceSecret(
      serializeAsOwner({ baseUrl: "http://192.168.1.20:8880" }, keyed),
    );
    expect(again).toMatchObject({
      apiKey: "local-test-key",
      ttsModel: "kokoro",
      sttModel: "whisper-1",
    });
    const moved = parseOpenAiCompatibleVoiceSecret(
      serializeAsOwner({ baseUrl: "http://192.168.1.21:8880" }, keyed),
    );
    expect(moved.apiKey).toBeUndefined();
    expect(moved.ttsModel).toBe(DEFAULT_COMPATIBLE_TTS_MODEL);
  });

  it("keeps the saved transcription model only for the same transcription server", () => {
    const newStt = parseOpenAiCompatibleVoiceSecret(
      serializeAsOwner(
        { baseUrl: "http://192.168.1.20:8880", sttBaseUrl: "http://192.168.1.30:9000" },
        keyed,
      ),
    );
    expect(newStt).toMatchObject({ ttsModel: "kokoro", sttModel: DEFAULT_COMPATIBLE_STT_MODEL });
    const split = serializeAsOwner({
      baseUrl: "http://192.168.1.20:8880",
      sttBaseUrl: "http://192.168.1.30:9000",
      sttModel: "whisper-large",
    });
    const mainMoved = parseOpenAiCompatibleVoiceSecret(
      serializeAsOwner({ baseUrl: "http://192.168.1.21:8880" }, split),
    );
    expect(mainMoved.sttModel).toBe("whisper-large");
    const backToMain = parseOpenAiCompatibleVoiceSecret(
      serializeAsOwner({ baseUrl: "http://192.168.1.20:8880", sttBaseUrl: "" }, split),
    );
    expect(backToMain.sttModel).toBe(DEFAULT_COMPATIBLE_STT_MODEL);
  });

  it("keeps vocabulary only for the same transcription server and lets the user clear it", () => {
    const connection = {
      baseUrl: "http://192.168.1.20:8880",
      sttBaseUrl: "http://192.168.1.30:9000",
    };
    const saved = serializeAsOwner({ ...connection, transcriptionVocabulary: " Acme, Xyla " });
    const savedHint = (value: string) =>
      openAiCompatibleVoiceServer(value)?.transcriptionVocabulary;

    expect(savedHint(saved)).toBe("Acme, Xyla");
    expect(savedHint(serializeAsOwner(connection, saved))).toBe("Acme, Xyla");
    expect(
      savedHint(serializeAsOwner({ ...connection, transcriptionVocabulary: "" }, saved)),
    ).toBeUndefined();
    expect(savedHint(serializeAsOwner({ ...connection, sttBaseUrl: "" }, saved))).toBeUndefined();
  });

  it("keeps a transcription key when both servers use the same address", () => {
    const secret = serializeAsOwner({
      baseUrl: "https://speech.example.com/v1",
      apiKey: "speech-key",
      sttBaseUrl: "https://speech.example.com",
      sttApiKey: "transcription-key",
    });
    expect(parseOpenAiCompatibleVoiceSecret(secret)).toMatchObject({
      sttBaseUrl: "https://speech.example.com/v1",
      apiKey: "speech-key",
      sttApiKey: "transcription-key",
    });
  });

  it("stores an explicitly configured transcription server", () => {
    const split = serializeAsOwner({
      baseUrl: "http://192.168.1.20:8880",
      sttBaseUrl: " http://192.168.1.30:9000 ",
    });
    expect(parseOpenAiCompatibleVoiceSecret(split).sttBaseUrl).toBe("http://192.168.1.30:9000/v1");
    expect(openAiCompatibleVoiceServer(split)?.sttEndpoint).toBe("http://192.168.1.30:9000/v1");
    const same = serializeAsOwner({
      baseUrl: "http://192.168.1.20:8880",
      sttBaseUrl: "http://192.168.1.20:8880/v1",
    });
    expect(parseOpenAiCompatibleVoiceSecret(same).sttBaseUrl).toBe("http://192.168.1.20:8880/v1");
    // Omitted keeps the saved transcription server; blank goes back to the main server.
    const kept = serializeAsOwner({ baseUrl: "http://192.168.1.20:8880" }, split);
    expect(parseOpenAiCompatibleVoiceSecret(kept).sttBaseUrl).toBe("http://192.168.1.30:9000/v1");
    const cleared = serializeAsOwner(
      { baseUrl: "http://192.168.1.20:8880", sttBaseUrl: "" },
      split,
    );
    expect(parseOpenAiCompatibleVoiceSecret(cleared).sttBaseUrl).toBeUndefined();
  });

  it("keeps each key with its own server", () => {
    const split = serializeAsOwner({
      baseUrl: "http://192.168.1.20:8880",
      sttBaseUrl: "http://192.168.1.30:9000",
      apiKey: "main-test-key",
      sttApiKey: "stt-test-key",
    });
    expect(parseOpenAiCompatibleVoiceSecret(split)).toMatchObject({
      apiKey: "main-test-key",
      sttApiKey: "stt-test-key",
    });
    // A client that does not know the fields keeps the transcription server and its key.
    const rekeyed = parseOpenAiCompatibleVoiceSecret(
      serializeAsOwner({ baseUrl: "http://192.168.1.20:8880", apiKey: "new-test-key" }, split),
    );
    expect(rekeyed).toMatchObject({
      apiKey: "new-test-key",
      sttBaseUrl: "http://192.168.1.30:9000/v1",
      sttApiKey: "stt-test-key",
    });
    // Moving only the main server leaves the transcription server and its key alone.
    const mainMoved = parseOpenAiCompatibleVoiceSecret(
      serializeAsOwner({ baseUrl: "http://192.168.1.21:8880" }, split),
    );
    expect(mainMoved).toMatchObject({
      baseUrl: "http://192.168.1.21:8880/v1",
      sttBaseUrl: "http://192.168.1.30:9000/v1",
      sttApiKey: "stt-test-key",
    });
    expect(mainMoved.apiKey).toBeUndefined();
    const moved = parseOpenAiCompatibleVoiceSecret(
      serializeAsOwner(
        { baseUrl: "http://192.168.1.20:8880", sttBaseUrl: "http://192.168.1.31:9000" },
        split,
      ),
    );
    expect(moved.apiKey).toBe("main-test-key");
    expect(moved.sttApiKey).toBeUndefined();
    const single = parseOpenAiCompatibleVoiceSecret(
      serializeAsOwner({ baseUrl: "http://192.168.1.20:8880", sttApiKey: "stt-test-key" }),
    );
    expect(single.sttApiKey).toBeUndefined();
  });

  it("checks the transcription server like the main server", () => {
    expect(() =>
      serializeOpenAiCompatibleVoiceSecret({
        baseUrl: "http://192.168.1.20:8880",
        sttBaseUrl: "http://192.168.1.30:9000",
      }),
    ).toThrow(
      "Private model endpoints need MCP_ALLOW_PRIVATE_ENDPOINT=true on the API and worker.",
    );
    expect(() =>
      serializeAsOwner({ baseUrl: "http://127.0.0.1:8810", sttBaseUrl: "http://169.254.169.254" }),
    ).toThrow(/blocked/);
    vi.stubEnv("RAKAZO_OPENAI_COMPAT_ALLOW_PUBLIC", "1");
    expect(() =>
      serializeAsOwner({
        baseUrl: "http://127.0.0.1:8810",
        sttBaseUrl: "http://speech.example.com",
        sttApiKey: "stt-test-key",
      }),
    ).toThrow(/must use HTTPS/);
    // The main key never goes to the transcription server, so it does not need HTTPS there.
    expect(() =>
      serializeAsOwner({
        baseUrl: "http://127.0.0.1:8810",
        sttBaseUrl: "http://speech.example.com",
        apiKey: "local-test-key",
      }),
    ).not.toThrow();
  });

  it("rejects a key that could break the Authorization header", () => {
    expect(() =>
      serializeAsOwner({
        baseUrl: "http://127.0.0.1:8810",
        apiKey: "abc\r\nx-injected: 1",
      }),
    ).toThrow("That API key has characters a key cannot contain.");
  });

  it("refuses an unreadable saved secret instead of sending it anywhere", () => {
    expect(() => parseOpenAiCompatibleVoiceSecret("sk-bare-key")).toThrow(/unreadable/);
    expect(openAiCompatibleVoiceServer("sk-bare-key")).toBeUndefined();
  });
});

describe("parseCompatibleVoiceList", () => {
  it("reads mlx-audio, Kokoro-FastAPI, and legacy string shapes", () => {
    expect(parseCompatibleVoiceList({ data: [{ id: "bf_emma", name: "bf_emma" }] })).toEqual([
      { id: "bf_emma", label: "Emma", description: "British English, female" },
    ]);
    expect(parseCompatibleVoiceList({ voices: [{ id: "am_adam", name: "am_adam" }] })[0]?.id).toBe(
      "am_adam",
    );
    expect(parseCompatibleVoiceList({ voices: ["zf_xiaobei"] })[0]).toEqual({
      id: "zf_xiaobei",
      label: "Xiaobei",
      description: "Mandarin Chinese, female",
    });
    expect(parseCompatibleVoiceList([{ id: "custom", name: "My Voice" }])).toEqual([
      { id: "custom", label: "My Voice" },
    ]);
  });

  it("keeps a server's voice list short: capped count and single-line names", () => {
    const many = Array.from({ length: 800 }, (_, index) => ({ id: `v${index}`, name: "x" }));
    expect(parseCompatibleVoiceList({ data: many })).toHaveLength(500);
    const [voice] = parseCompatibleVoiceList([{ id: "long", name: `a\nb${"c".repeat(300)}` }]);
    expect(voice?.label).toHaveLength(120);
    expect(voice?.label.startsWith("a b")).toBe(true);
  });

  it("puts af_heart first so it becomes the default voice, and drops junk", () => {
    const voices = parseCompatibleVoiceList({
      data: [{ id: "af_alloy" }, { id: 7 }, { id: "" }, { id: "af_heart" }, { id: "af_alloy" }],
    });
    expect(voices.map((voice) => voice.id)).toEqual(["af_heart", "af_alloy"]);
  });
});

describe("suggestedVoices", () => {
  it("reads the voices a strict server says the model takes", () => {
    expect(
      suggestedVoices({
        error: {
          message:
            'Voice "alloy" is not supported by model "tts-qwen3-0-6b". Try using a supported voice: Vivian, Serena, Ono_Anna, Sohee, Uncle_Fu, ....',
        },
      }),
    ).toEqual(["Vivian", "Serena", "Ono_Anna", "Sohee", "Uncle_Fu"]);
  });

  it("keeps the list short and drops anything that is not a voice id", () => {
    const many = Array.from({ length: 20 }, (_, index) => `voice${index}`).join(", ");
    expect(suggestedVoices({ detail: `valid voices: ${many}` })).toHaveLength(8);
    expect(suggestedVoices({ detail: "Supported voices: tara, a b, tara" })).toEqual(["tara"]);
    // Brackets a server wraps an id in are not part of it.
    expect(suggestedVoices({ detail: "Supported voices: <tara>" })).toEqual(["tara"]);
  });

  it("keeps a dotted id whole", () => {
    expect(suggestedVoices({ detail: "valid voices: voice.v1, Serena." })).toEqual([
      "voice.v1",
      "Serena",
    ]);
    expect(suggestedVoices({ detail: "valid voices: voice.v1." })).toEqual(["voice.v1"]);
  });

  it("does not read an explicitly unsupported list as alternatives", () => {
    expect(suggestedVoices({ detail: "unsupported voices: evil, bad" })).toEqual([]);
  });

  it("finds nothing in a body that names no list", () => {
    expect(suggestedVoices({ detail: 'Voice "alloy" is not supported by model "x"' })).toEqual([]);
    expect(suggestedVoices({ detail: "supported voices are these" })).toEqual([]);
    expect(suggestedVoices(null)).toEqual([]);
  });
});

describe("kokoroLangCode", () => {
  it("takes the language from Kokoro voice ids only", () => {
    expect(kokoroLangCode("af_heart")).toBe("a");
    expect(kokoroLangCode("jf_alpha")).toBe("j");
    expect(kokoroLangCode("alloy")).toBeUndefined();
    expect(kokoroLangCode("xf_unknown")).toBeUndefined();
  });
});

describe("OpenAiCompatibleVoiceProvider", () => {
  it("verifies against /models without an auth header when there is no key", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"data":[]}'));
    await expect(provider(fetchMock).verify(keyless, ctx)).resolves.toEqual({ ok: true });
    expect(calledInit(fetchMock).redirect).toBe("error");
    expect(calledUrl(fetchMock)).toBe("http://100.64.0.10:8810/v1/models");
    expect(new Headers(calledInit(fetchMock).headers).has("authorization")).toBe(false);
  });

  it("falls back to the voice list when the server has no /models", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("Not Found", { status: 404 }))
      .mockResolvedValueOnce(new Response('{"voices":[]}'));
    await expect(provider(fetchMock).verify(keyed, ctx)).resolves.toEqual({ ok: true });
    expect(calledUrl(fetchMock, 1)).toBe("http://192.168.1.20:8880/v1/audio/voices?model=kokoro");
    expect(new Headers(calledInit(fetchMock, 1).headers).get("authorization")).toBe(
      "Bearer local-test-key",
    );
  });

  it("reports a rejected key and an unreachable server", async () => {
    const rejected = vi.fn().mockResolvedValue(new Response("{}", { status: 401 }));
    await expect(provider(rejected).verify(keyed, ctx)).resolves.toMatchObject({
      ok: false,
      message: expect.stringContaining("rejected that key"),
    });
    const down = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
    await expect(provider(down).verify(keyless, ctx)).resolves.toEqual({
      ok: false,
      message: "Couldn't reach the speech server at http://100.64.0.10:8810.",
    });
  });

  it("reports only the status when the check fails, never the server's body", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ detail: "internal admin token abc" }), { status: 500 }),
      );
    const result = await provider(fetchMock).verify(keyless, ctx);
    expect(result).toEqual({ ok: false, message: "Checking the speech server failed (500)" });
  });

  it("lists the server's voices and falls back to Kokoro voices without a list", async () => {
    const listed = vi
      .fn()
      .mockResolvedValue(new Response('{"data":[{"id":"am_michael","name":"am_michael"}]}'));
    expect(await provider(listed).listVoices(keyless, ctx)).toEqual([
      { id: "am_michael", label: "Michael", description: "American English, male" },
    ]);
    expect(calledInit(listed).redirect).toBe("error");
    expect(calledUrl(listed)).toBe(
      `http://100.64.0.10:8810/v1/audio/voices?model=${encodeURIComponent(DEFAULT_COMPATIBLE_TTS_MODEL)}`,
    );
    const missing = vi.fn().mockResolvedValue(new Response("Not Found", { status: 404 }));
    const fallback = await provider(missing).listVoices(keyless, ctx);
    expect(await provider(missing).listVoices(keyless, ctx, { confirmedOnly: true })).toEqual([]);
    expect(fallback[0]).toEqual({
      id: "af_heart",
      label: "Heart",
      description: "American English, female",
    });
  });

  it("falls back to the standard OpenAI voices when the speech model is not Kokoro", async () => {
    const hosted = serializeAsOwner({
      baseUrl: "https://speech.example.test/api/v1",
      apiKey: "test-key-123",
      ttsModel: "openai/gpt-4o-mini-tts",
    });
    const missing = vi.fn().mockResolvedValue(new Response("Not Found", { status: 404 }));
    const voices = await provider(missing).listVoices(hosted, ctx);
    expect(voices[0]?.id).toBe("alloy");
    expect(voices.some((voice) => voice.id === "af_heart")).toBe(false);
  });

  it("speaks MP3 with the saved model and the voice's Kokoro language", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "audio/mpeg" } }),
      );
    const clip = await provider(fetchMock).synthesize(
      { text: "Hola", voiceId: "ef_dora", apiKey: keyed },
      ctx,
    );
    expect(clip).toEqual({ bytes: new Uint8Array([1, 2, 3]), mimeType: "audio/mpeg" });
    expect(calledInit(fetchMock).redirect).toBe("error");
    expect(calledUrl(fetchMock)).toBe("http://192.168.1.20:8880/v1/audio/speech");
    expect(JSON.parse(String(calledInit(fetchMock).body))).toEqual({
      model: "kokoro",
      voice: "ef_dora",
      input: "Hola",
      response_format: "mp3",
      lang_code: "e",
    });
  });

  it("caps and flattens a long server error", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ detail: `line one\nline two ${"x".repeat(500)}` }), {
        status: 400,
      }),
    );
    const error = await provider(fetchMock)
      .synthesize({ text: "Hi", voiceId: "af_heart", apiKey: keyless }, ctx)
      .catch((caught: Error) => caught);
    expect((error as Error).message).toMatch(/^speaking failed: line one line two x+$/);
    expect((error as Error).message.length).toBeLessThan(200);
  });

  it("does not fall back to stock voices when the address is blocked", async () => {
    const fetchMock = vi.fn();
    const tampered = JSON.stringify({
      ...parseOpenAiCompatibleVoiceSecret(keyless),
      baseUrl: "http://169.254.169.254/v1",
    });
    await expect(provider(fetchMock).listVoices(tampered, ctx)).rejects.toThrow(/blocked/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a speech reply that is not MP3 audio", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response("<html>login</html>", { headers: { "content-type": "text/html" } }),
      );
    await expect(
      provider(fetchMock).synthesize({ text: "Hi", voiceId: "af_heart", apiKey: keyless }, ctx),
    ).rejects.toThrow("The speech server did not return MP3 audio.");
    const mp3 = vi
      .fn()
      .mockResolvedValue(
        new Response(new Uint8Array([1]), { headers: { "content-type": "audio/mp3" } }),
      );
    await expect(
      provider(mp3).synthesize({ text: "Hi", voiceId: "af_heart", apiKey: keyless }, ctx),
    ).resolves.toMatchObject({ mimeType: "audio/mpeg" });
  });

  it("omits lang_code for voices that are not Kokoro ids", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(new Uint8Array([1]), { headers: { "content-type": "audio/mpeg" } }),
      );
    await provider(fetchMock).synthesize({ text: "Hi", voiceId: "alloy", apiKey: keyless }, ctx);
    expect(JSON.parse(String(calledInit(fetchMock).body))).not.toHaveProperty("lang_code");
  });

  it("retries without lang_code when a strict server names it as unrecognized", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: "Invalid request parameters",
            details: { _errors: ["Unrecognized key(s) in object: 'lang_code'"] },
          }),
          { status: 400 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "audio/mpeg" } }),
      );
    await expect(
      provider(fetchMock).synthesize({ text: "Hi", voiceId: "af_heart", apiKey: keyed }, ctx),
    ).resolves.toMatchObject({ mimeType: "audio/mpeg" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(calledInit(fetchMock).body))).toHaveProperty("lang_code");
    expect(JSON.parse(String(calledInit(fetchMock, 1).body))).not.toHaveProperty("lang_code");
  });

  it("retries without lang_code when only a structured keys array names it", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ issues: [{ code: "unrecognized_keys", keys: ["lang_code"] }] }),
          { status: 422 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(new Uint8Array([1]), { headers: { "content-type": "audio/mpeg" } }),
      );
    await expect(
      provider(fetchMock).synthesize({ text: "Hi", voiceId: "af_heart", apiKey: keyed }, ctx),
    ).resolves.toMatchObject({ mimeType: "audio/mpeg" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(calledInit(fetchMock, 1).body))).not.toHaveProperty("lang_code");
  });

  it("keeps lang_code off the substitute once the server has refused it", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "Unrecognized key(s) in object: 'lang_code'" }), {
          status: 400,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: "Voice af_heart is retired. Try a supported voice: af_bella." }),
          { status: 400 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(new Uint8Array([1]), { headers: { "content-type": "audio/mpeg" } }),
      );
    await expect(
      provider(fetchMock).synthesize({ text: "Hi", voiceId: "af_heart", apiKey: keyed }, ctx),
    ).resolves.toMatchObject({ voiceId: "af_bella" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(JSON.parse(String(calledInit(fetchMock, 1).body))).not.toHaveProperty("lang_code");
    expect(JSON.parse(String(calledInit(fetchMock, 2).body))).not.toHaveProperty("lang_code");
  });

  it("drops lang_code from a suggested Kokoro voice when the server refuses it", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "Voice alloy is unknown. Valid voices: af_bella." }), {
          status: 400,
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "Unrecognized key(s) in object: 'lang_code'" }), {
          status: 400,
        }),
      )
      .mockResolvedValueOnce(
        new Response(new Uint8Array([1]), { headers: { "content-type": "audio/mpeg" } }),
      );
    await expect(
      provider(fetchMock).synthesize({ text: "Hi", voiceId: "alloy", apiKey: keyed }, ctx),
    ).resolves.toMatchObject({ voiceId: "af_bella" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(JSON.parse(String(calledInit(fetchMock, 1).body))).toHaveProperty("lang_code");
    expect(JSON.parse(String(calledInit(fetchMock, 2).body))).not.toHaveProperty("lang_code");
  });

  it("retries with the voice the server suggests and reports the one it used", async () => {
    const refusal = {
      error: {
        message:
          'Voice "alloy" is not supported by model "tts-qwen3-0-6b". Try using a supported voice: Vivian, Serena.',
      },
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(refusal), { status: 400 }))
      .mockResolvedValueOnce(
        new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "audio/mpeg" } }),
      );
    await expect(
      provider(fetchMock).synthesize({ text: "Hi", voiceId: "alloy", apiKey: keyless }, ctx),
    ).resolves.toMatchObject({ mimeType: "audio/mpeg", voiceId: "Vivian" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(calledInit(fetchMock, 1).body)).voice).toBe("Vivian");
  });

  it("reports the requested voice only when it was not substituted", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(new Uint8Array([1]), { headers: { "content-type": "audio/mpeg" } }),
      );
    await expect(
      provider(fetchMock).synthesize({ text: "Hi", voiceId: "alloy", apiKey: keyless }, ctx),
    ).resolves.not.toHaveProperty("voiceId");
  });

  it("reports the substitute's own refusal, including an array-shaped detail", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: 'Voice "alloy" is not supported. Try using a supported voice: Vivian.',
          }),
          { status: 400 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ detail: [{ msg: "Voice Vivian is retired." }] }), {
          status: 422,
        }),
      );
    await expect(
      provider(fetchMock).synthesize({ text: "Hi", voiceId: "alloy", apiKey: keyless }, ctx),
    ).rejects.toThrow(/Voice Vivian is retired\./);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not retry a 400 that never mentions lang_code", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: 'Voice "alloy" is not supported by model' }), {
        status: 400,
      }),
    );
    await expect(
      provider(fetchMock).synthesize({ text: "Hi", voiceId: "af_heart", apiKey: keyed }, ctx),
    ).rejects.toThrow(/not supported/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("falls back to the message when a refusal's detail list is empty", async () => {
    const body = JSON.stringify({ detail: [], message: "Model unavailable" });
    const fetchMock = vi.fn().mockResolvedValue(new Response(body, { status: 503 }));
    await expect(
      provider(fetchMock).synthesize({ text: "Hi", voiceId: "alloy", apiKey: keyless }, ctx),
    ).rejects.toMatchObject({ cause: { message: expect.stringMatching(/Model unavailable/) } });
  });

  it("surfaces the server's error detail when speaking fails", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ detail: "Model not found" }), { status: 400 }),
      );
    await expect(
      provider(fetchMock).synthesize({ text: "Hi", voiceId: "af_heart", apiKey: keyless }, ctx),
    ).rejects.toThrow("speaking failed: Model not found");
  });

  it.each(["speaking", "transcribing"])(
    "surfaces and sanitizes a nested server error when %s fails",
    async (operation) => {
      const detail = `Model fake-tts was not found\nlocal-test-key ${"x".repeat(200)}`;
      const fetchMock = vi
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify({ error: { message: detail } }), { status: 404 }),
        );
      const voice = provider(fetchMock);
      const result =
        operation === "speaking"
          ? voice.synthesize({ text: "Hi", voiceId: "alloy", apiKey: keyed }, ctx)
          : voice.transcribe(
              { audio: new Uint8Array([1]), mimeType: "audio/webm", apiKey: keyed },
              ctx,
            );
      const error = await result.catch((caught: Error) => caught);
      expect((error as Error).message).toBe(
        `${operation} failed: ${`Model fake-tts was not found [redacted] ${"x".repeat(200)}`.slice(0, 160)}`,
      );
    },
  );

  it.each(["not JSON", "null", '{"error":{"message":42}}'])(
    "falls back to the status for an invalid error body: %s",
    async (body) => {
      const fetchMock = vi.fn().mockResolvedValue(new Response(body, { status: 404 }));
      await expect(
        provider(fetchMock).synthesize({ text: "Hi", voiceId: "alloy", apiKey: keyless }, ctx),
      ).rejects.toThrow("speaking failed (404)");
    },
  );

  it("reads an insufficient_quota 429 as spent credit", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(
          JSON.stringify({ error: { message: "No credits", code: "insufficient_quota" } }),
          { status: 429 },
        ),
      );
    await expect(
      provider(fetchMock).synthesize({ text: "Hi", voiceId: "af_heart", apiKey: keyless }, ctx),
    ).rejects.toMatchObject({ code: "VOICE_OUT_OF_CREDIT" });
  });

  it("asks for OpenAI JSON transcripts and names iPhone recordings as m4a", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"text":" hello there "}'));
    const result = await provider(fetchMock).transcribe(
      { audio: new Uint8Array([1]), mimeType: "audio/mp4", language: "en-US", apiKey: keyless },
      ctx,
    );
    expect(result).toEqual({ text: "hello there" });
    expect(calledInit(fetchMock).redirect).toBe("error");
    expect(calledUrl(fetchMock)).toBe("http://100.64.0.10:8810/v1/audio/transcriptions");
    const form = calledInit(fetchMock).body as FormData;
    expect(form.get("model")).toBe(DEFAULT_COMPATIBLE_STT_MODEL);
    expect(form.get("response_format")).toBe("json");
    expect(form.has("prompt")).toBe(false);
    expect(form.get("language")).toBe("en");
    expect((form.get("file") as File).name).toBe("speech.m4a");
  });

  it("redacts vocabulary and its embedded API key when echoed in a transcription error", async () => {
    const apiKey = serializeAsOwner({
      baseUrl: "http://192.168.1.20:8880",
      apiKey: "example-key",
      transcriptionVocabulary: "Acme, example-key, Xyla",
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        Response.json({ detail: 'Unsupported prompt "Acme, example-key, Xyla"' }, { status: 400 }),
      );
    await expect(
      provider(fetchMock).transcribe(
        { audio: new Uint8Array([1]), mimeType: "audio/webm", apiKey },
        ctx,
      ),
    ).rejects.toThrow('Unsupported prompt "[redacted]"');
  });

  it("transcribes on the separate transcription server and speaks on the main one", async () => {
    const split = serializeAsOwner({
      baseUrl: "http://192.168.1.20:8880",
      sttBaseUrl: "http://192.168.1.30:9000",
      apiKey: "main-test-key",
      sttApiKey: "stt-test-key",
      transcriptionVocabulary: "Acme, Xyla",
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('{"text":"hi"}'))
      .mockResolvedValueOnce(
        new Response(new Uint8Array([1]), { headers: { "content-type": "audio/mpeg" } }),
      );
    await provider(fetchMock).transcribe(
      { audio: new Uint8Array([1]), mimeType: "audio/webm", apiKey: split },
      ctx,
    );
    await provider(fetchMock).synthesize({ text: "hi", voiceId: "af_heart", apiKey: split }, ctx);
    expect(calledUrl(fetchMock, 0)).toBe("http://192.168.1.30:9000/v1/audio/transcriptions");
    expect(calledInit(fetchMock, 0).headers).toEqual({ authorization: "Bearer stt-test-key" });
    expect((calledInit(fetchMock, 0).body as FormData).get("prompt")).toBe("Acme, Xyla");
    expect(JSON.parse(calledInit(fetchMock, 1).body as string)).not.toHaveProperty("prompt");
    expect(calledUrl(fetchMock, 1)).toBe("http://192.168.1.20:8880/v1/audio/speech");
    expect(calledInit(fetchMock, 1).headers).toMatchObject({
      authorization: "Bearer main-test-key",
    });
    const keylessStt = serializeAsOwner({
      baseUrl: "http://192.168.1.20:8880",
      sttBaseUrl: "http://192.168.1.30:9000",
      apiKey: "main-test-key",
    });
    const sttOnly = vi.fn().mockResolvedValue(new Response('{"text":"hi"}'));
    await provider(sttOnly).transcribe(
      { audio: new Uint8Array([1]), mimeType: "audio/webm", apiKey: keylessStt },
      ctx,
    );
    expect(calledInit(sttOnly).headers).toEqual({});
  });

  it("accepts a plain-text transcript body", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("hello there\n"));
    await expect(
      provider(fetchMock).transcribe(
        { audio: new Uint8Array([1]), mimeType: "audio/webm", apiKey: keyless },
        ctx,
      ),
    ).resolves.toEqual({ text: "hello there" });
  });

  it.each(["1234", "true", "null", '"quoted"'])(
    "keeps a text/plain transcript that looks like JSON: %s",
    async (spoken) => {
      const fetchMock = vi
        .fn()
        .mockResolvedValue(new Response(spoken, { headers: { "content-type": "text/plain" } }));
      await expect(
        provider(fetchMock).transcribe(
          { audio: new Uint8Array([1]), mimeType: "audio/webm", apiKey: keyless },
          ctx,
        ),
      ).resolves.toEqual({ text: spoken });
    },
  );

  it("refuses a non-text, non-JSON transcription reply", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response("<html>login</html>", { headers: { "content-type": "text/html" } }),
      );
    await expect(
      provider(fetchMock).transcribe(
        { audio: new Uint8Array([1]), mimeType: "audio/webm", apiKey: keyless },
        ctx,
      ),
    ).rejects.toThrow("The speech server did not return a transcript.");
  });

  it("refuses a saved base URL that now points somewhere blocked", async () => {
    const fetchMock = vi.fn();
    const tampered = JSON.stringify({
      ...parseOpenAiCompatibleVoiceSecret(keyless),
      baseUrl: "http://169.254.169.254/v1",
    });
    await expect(
      provider(fetchMock).synthesize({ text: "Hi", voiceId: "af_heart", apiKey: tampered }, ctx),
    ).rejects.toThrow(/blocked/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

it.each(["text/html", "audio/wav", "", `text/${"x".repeat(500)}`])(
  "rejects speech content type %s without echoing server headers",
  async (type) => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(new Uint8Array([1]), { headers: type ? { "content-type": type } : {} }),
      );
    await expect(
      provider(fetchMock).synthesize({ text: "Hi", voiceId: "alloy", apiKey: keyless }, ctx),
    ).rejects.toThrow("The speech server did not return MP3 audio.");
  },
);

it("does not echo a key reflected in a server error", async () => {
  const fetchMock = vi
    .fn()
    .mockResolvedValue(
      new Response(JSON.stringify({ detail: "Invalid local-test-key" }), { status: 400 }),
    );
  const error = await provider(fetchMock)
    .synthesize({ text: "Hi", voiceId: "alloy", apiKey: keyed }, ctx)
    .catch((error: Error) => error);
  expect((error as Error).message).toBe("speaking failed: Invalid [redacted]");
});

it("rejects HTML transcripts even when their bodies parse as JSON", async () => {
  const fetchMock = vi.fn().mockResolvedValue(
    new Response('{"text":"login"}', {
      headers: { "content-type": "text/html" },
    }),
  );
  await expect(
    provider(fetchMock).transcribe(
      { audio: new Uint8Array([1]), mimeType: "audio/webm", apiKey: keyless },
      ctx,
    ),
  ).rejects.toThrow("The speech server did not return a transcript.");
});

it("does not expose transport error details while verifying a keyed server", async () => {
  const fetchMock = vi.fn().mockRejectedValue(new Error(`local-test-key\n${"x".repeat(500)}`));
  await expect(provider(fetchMock).verify(keyed, ctx)).resolves.toEqual({
    ok: false,
    message: "Couldn't reach the speech server at http://192.168.1.20:8880.",
  });
});
