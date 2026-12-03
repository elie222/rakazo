import type {
  AdapterContext,
  AdapterDescriptor,
  LiveVoiceAudioFrame,
  LiveVoiceEvent,
  LiveVoiceRequest,
  LiveVoiceSession,
  SpeechClip,
  VoiceCapabilities,
  VoiceInfo,
  VoiceModelInfo,
  VoiceProvider,
  VoiceSynthesizeRequest,
  VoiceVerifyResult,
} from "@rakazo/adapter-kit";
import WebSocket from "ws";
import { parsePcmContentType, pcmToWav } from "../../../voice/pcm-wav.js";
import type { VoiceProviderDefinition } from "../../../voice/voice-provider-descriptor.js";

export const GEMINI_LIVE_PROVIDER_ID = "gemini-live";

const DEFAULT_LIVE_MODEL = "gemini-3.1-flash-live-preview";
const LIVE_MODELS: VoiceModelInfo[] = [
  { id: DEFAULT_LIVE_MODEL, label: "Gemini 3.1 Flash Live" },
  { id: "gemini-3.8-live", label: "Gemini 3.8 Live" },
  { id: "gemini-3.8-live-extended-thinking", label: "Gemini 3.8 Live Extended Thinking" },
];
const LIVE_VOICES: VoiceInfo[] = [
  { id: "Aoede", label: "Aoede" },
  { id: "Charon", label: "Charon" },
  { id: "Fenrir", label: "Fenrir" },
  { id: "Kore", label: "Kore" },
  { id: "Leda", label: "Leda" },
  { id: "Orion", label: "Orion" },
  { id: "Orus", label: "Orus" },
  { id: "Puck", label: "Puck" },
  { id: "Zephyr", label: "Zephyr" },
];

const LIVE_WS_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const MODELS_URL = "https://generativelanguage.googleapis.com/v1beta/models";
const INPUT_SAMPLE_RATE = 16000;
const OPEN_TIMEOUT_MS = 15_000;

type Socket = WebSocket;
type SocketFactory = (url: string) => Socket;

/** One live session: microphone frames up, model audio and transcripts back, until closed. */
export class GeminiLiveSession implements LiveVoiceSession {
  private socket?: Socket;
  private readonly pending: LiveVoiceEvent[] = [];
  private readonly waiters: Array<() => void> = [];
  private finished = false;

  constructor(
    private readonly request: LiveVoiceRequest,
    private readonly socketFactory: SocketFactory = (url) => new WebSocket(url) as Socket,
  ) {}

  async open(): Promise<void> {
    const preflight = await fetch(`${MODELS_URL}?key=${encodeURIComponent(this.request.apiKey)}`, {
      signal: this.request.signal,
    });
    if (!preflight.ok) {
      throw new Error("Google rejected the API key. Check the Gemini API key in Voice settings.");
    }
    const socket = this.socketFactory(
      `${LIVE_WS_URL}?key=${encodeURIComponent(this.request.apiKey)}`,
    );
    this.socket = socket;
    socket.on("message", (data: WebSocket.RawData) => this.handleMessage(data));
    socket.on("error", () => this.finish({ reason: "The voice connection failed." }));
    socket.on("close", () => this.finish({}));
    this.request.signal?.addEventListener("abort", () => this.close(), { once: true });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("The voice session did not connect in time.")),
        OPEN_TIMEOUT_MS,
      );
      socket.on("open", () => {
        clearTimeout(timer);
        const generationConfig: Record<string, unknown> = {
          responseModalities: ["AUDIO"],
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: this.request.voiceId } },
          },
        };
        if (this.request.model?.includes("extended-thinking")) {
          generationConfig.thinkingConfig = { thinkingLevel: "MEDIUM" };
        }
        socket.send(
          JSON.stringify({
            setup: {
              model: `models/${this.request.model || DEFAULT_LIVE_MODEL}`,
              generationConfig,
              ...(this.request.systemInstruction
                ? { systemInstruction: { parts: [{ text: this.request.systemInstruction }] } }
                : {}),
            },
          }),
        );
        resolve();
      });
      socket.on("error", (error: Error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
  }

  sendAudio(frame: LiveVoiceAudioFrame): void {
    if (frame.sampleRate !== INPUT_SAMPLE_RATE) {
      throw new Error("Live microphone audio must be 16 kHz mono PCM16.");
    }
    this.send({
      realtimeInput: {
        audio: {
          data: Buffer.from(frame.pcm).toString("base64"),
          mimeType: `audio/pcm;rate=${frame.sampleRate}`,
        },
      },
    });
  }

  sendText(text: string): void {
    this.send({ realtimeInput: { text } });
  }

  endTurn(): void {
    this.send({ realtimeInput: { audioStreamEnd: true } });
  }

  interrupt(): void {
    // The provider detects barge-in itself and reports it as an "interrupted" event.
  }

  close(): void {
    this.socket?.close();
    this.finish({});
  }

  async *events(): AsyncGenerator<LiveVoiceEvent, void, undefined> {
    while (true) {
      const next = this.pending.shift();
      if (next) {
        yield next;
        if (next.kind === "closed") return;
        continue;
      }
      if (this.finished) return;
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
  }

  private send(message: unknown): void {
    if (this.finished) return;
    this.socket?.send(JSON.stringify(message));
  }

  private emit(event: LiveVoiceEvent): void {
    this.pending.push(event);
    this.waiters.splice(0).forEach((wake) => {
      wake();
    });
  }

  private finish(event: { reason?: string }): void {
    if (this.finished) return;
    this.finished = true;
    this.emit({ kind: "closed", reason: event.reason });
  }

  private handleMessage(raw: WebSocket.RawData): void {
    let message: unknown;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      return;
    }
    const frame = message as {
      goAway?: unknown;
      serverContent?: {
        modelTurn?: {
          parts?: Array<{
            inlineData?: { data?: string; mimeType?: string; mime_type?: string };
            inline_data?: { data?: string; mimeType?: string; mime_type?: string };
          }>;
        };
        inputTranscript?: unknown;
        outputTranscript?: unknown;
        interrupted?: boolean;
        turnComplete?: boolean;
      };
    };
    if (frame.goAway) this.emit({ kind: "closing" });
    const content = frame.serverContent;
    if (!content) return;
    for (const part of content.modelTurn?.parts ?? []) {
      const inline = part.inlineData ?? part.inline_data;
      if (inline?.data && /audio\//.test(inline.mimeType ?? inline.mime_type ?? "")) {
        this.emit({
          kind: "audio",
          pcm: new Uint8Array(Buffer.from(inline.data, "base64")),
          sampleRate: parsePcmContentType(inline.mimeType ?? inline.mime_type ?? "")?.sampleRate ?? 24000,
        });
      }
    }
    if (content.inputTranscript) {
      this.emit({ kind: "inputTranscript", text: transcriptText(content.inputTranscript) });
    }
    if (content.outputTranscript) {
      this.emit({ kind: "outputTranscript", text: transcriptText(content.outputTranscript) });
    }
    if (content.interrupted) this.emit({ kind: "interrupted" });
    if (content.turnComplete) this.emit({ kind: "turnComplete" });
  }
}

function transcriptText(transcript: unknown): string {
  if (typeof transcript === "string") return transcript;
  return (transcript as { text?: string })?.text ?? "";
}

export class GeminiLiveVoiceProvider implements VoiceProvider {
  constructor(private readonly socketFactory?: SocketFactory) {}

  describe(): AdapterDescriptor<VoiceCapabilities> {
    return {
      id: GEMINI_LIVE_PROVIDER_ID,
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { catalog: true, synthesize: true, transcribe: false, live: true },
    };
  }

  async verify(apiKey: string, context: AdapterContext): Promise<VoiceVerifyResult> {
    const response = await fetch(`${MODELS_URL}?key=${encodeURIComponent(apiKey)}`, {
      signal: context.signal,
    });
    if (response.ok) return { ok: true };
    return {
      ok: false,
      message: "Google rejected the API key. Check the Gemini API key in Voice settings.",
    };
  }

  listVoices(_apiKey: string, _context: AdapterContext): Promise<VoiceInfo[]> {
    return Promise.resolve(LIVE_VOICES);
  }

  listModels(_apiKey: string, _context: AdapterContext): Promise<VoiceModelInfo[]> {
    return Promise.resolve(LIVE_MODELS);
  }

  /** A one-shot session: send one text turn and collect its spoken reply as a WAV clip. */
  async synthesize(request: VoiceSynthesizeRequest, _context: AdapterContext): Promise<SpeechClip> {
    const session = new GeminiLiveSession(
      { apiKey: request.apiKey, voiceId: request.voiceId, model: request.model },
      this.socketFactory,
    );
    await session.open();
    const chunks: Uint8Array[] = [];
    let sampleRate = 24000;
    const closed = session.events();
    session.sendText(request.text);
    session.endTurn();
    try {
      for await (const event of closed) {
        if (event.kind === "audio") {
          chunks.push(event.pcm);
          sampleRate = event.sampleRate;
        }
        if (event.kind === "turnComplete") break;
      }
    } finally {
      session.close();
    }
    if (chunks.length === 0) throw new Error("The voice session returned no audio.");
    const pcm = Buffer.concat(chunks);
    return {
      bytes: pcmToWav(pcm, { sampleRate, channels: 1 }),
      mimeType: "audio/wav",
    };
  }

  async openLive(request: LiveVoiceRequest, _context: AdapterContext): Promise<LiveVoiceSession> {
    const session = new GeminiLiveSession(request, this.socketFactory);
    await session.open();
    return session;
  }
}

export const geminiLiveVoice: VoiceProviderDefinition = {
  catalog: {
    name: "Gemini Live",
    description: "Real-time two-way voice calls with Google's Gemini Live API.",
    transcribe: false,
    speechModel: true,
    speechModels: true,
    live: true,
  },
  create: () => new GeminiLiveVoiceProvider(),
};
