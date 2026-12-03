import { EventEmitter } from "node:events";
import type { AdapterContext } from "@rakazo/adapter-kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GeminiLiveSession, GeminiLiveVoiceProvider } from "./gemini-live-voice.js";

/** Opens itself when the session subscribes, and answers a completed turn on audioStreamEnd. */
class StubSocket extends EventEmitter {
  readonly sent: string[] = [];
  private opened = false;

  override on(event: string, listener: (...args: unknown[]) => void): this {
    super.on(event, listener);
    if (event === "open" && !this.opened) {
      this.opened = true;
      queueMicrotask(() => this.emit("open"));
    }
    return this;
  }

  send(data: string): void {
    this.sent.push(data);
    const message = JSON.parse(data);
    if (message.realtimeInput?.audioStreamEnd) {
      queueMicrotask(() =>
        this.emit(
          "message",
          JSON.stringify({
            serverContent: {
              modelTurn: {
                parts: [
                  {
                    inlineData: {
                      data: Buffer.from([1, 2, 3, 4]).toString("base64"),
                      mimeType: "audio/pcm;rate=24000",
                    },
                  },
                ],
              },
              turnComplete: true,
            },
          }),
        ),
      );
    }
  }

  close(): void {
    this.emit("close");
  }
}

function stubbedSession() {
  const socket = new StubSocket();
  const session = new GeminiLiveSession({ apiKey: "k", voiceId: "Kore" }, () => socket as never);
  return { session, socket };
}

beforeEach(() => {
  vi.stubGlobal("fetch", async () => Response.json({ models: [] }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("GeminiLiveVoiceProvider", () => {
  it("declares the live capability and static voices", async () => {
    const provider = new GeminiLiveVoiceProvider();
    expect(provider.describe().capabilities).toEqual({
      catalog: true,
      synthesize: true,
      transcribe: false,
      live: true,
    });
    await expect(provider.listVoices("", {} as AdapterContext)).resolves.toHaveLength(9);
    await expect(provider.listModels("", {} as AdapterContext)).resolves.toHaveLength(3);
  });

  it("sends a setup frame with the selected voice and model on open", async () => {
    const { session, socket } = stubbedSession();
    await session.open();
    const setup = JSON.parse(socket.sent[0]!).setup;
    expect(setup.model).toBe("models/gemini-3.1-flash-live-preview");
    expect(setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName).toBe(
      "Kore",
    );
    expect(setup.generationConfig.responseModalities).toEqual(["AUDIO"]);
  });

  it("maps microphone frames and server content into session events", async () => {
    const { session, socket } = stubbedSession();
    await session.open();

    session.sendAudio({ pcm: new Uint8Array([1, 2, 3, 4]), sampleRate: 16000 });
    const sent = JSON.parse(socket.sent[1]!);
    expect(sent.realtimeInput.audio).toEqual({
      data: Buffer.from([1, 2, 3, 4]).toString("base64"),
      mimeType: "audio/pcm;rate=16000",
    });
    const events = session.events();
    socket.emit(
      "message",
      JSON.stringify({
        serverContent: {
          modelTurn: {
            parts: [
              {
                inlineData: {
                  data: Buffer.from([5, 6, 7, 8]).toString("base64"),
                  mimeType: "audio/pcm;rate=24000",
                },
              },
            ],
          },
          outputTranscript: { text: "hello there" },
          interrupted: true,
          turnComplete: true,
        },
      }),
    );
    const audio = (await events.next()).value;
    expect(audio).toMatchObject({ kind: "audio", sampleRate: 24000 });
    expect((await events.next()).value).toEqual({ kind: "outputTranscript", text: "hello there" });
    expect((await events.next()).value).toEqual({ kind: "interrupted" });
    expect((await events.next()).value).toEqual({ kind: "turnComplete" });

    socket.close();
    expect((await events.next()).value).toMatchObject({ kind: "closed" });
    expect((await events.next()).done).toBe(true);
  });

  it("sends an audioStreamEnd frame when the turn ends", async () => {
    const { session, socket } = stubbedSession();
    await session.open();
    session.endTurn();
    expect(JSON.parse(socket.sent[1]!)).toEqual({ realtimeInput: { audioStreamEnd: true } });
  });

  it("rejects the session when the key is refused", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ error: {} }, { status: 401 }));
    const { session } = stubbedSession();
    await expect(session.open()).rejects.toThrow("rejected the API key");
  });

  it("reports goAway as closing before the session ends", async () => {
    const { session, socket } = stubbedSession();
    await session.open();
    const events = session.events();
    socket.emit("message", JSON.stringify({ goAway: { timeLeft: "60s" } }));
    expect((await events.next()).value).toEqual({ kind: "closing" });
  });

  it("collects a spoken reply as a playable WAV clip", async () => {
    const socket = new StubSocket();
    const provider = new GeminiLiveVoiceProvider(() => socket as never);
    const speech = await provider.synthesize(
      { text: "Hi", voiceId: "Kore", apiKey: "k" },
      {} as AdapterContext,
    );
    expect(speech.mimeType).toBe("audio/wav");
    expect(new TextDecoder().decode(speech.bytes.subarray(0, 4))).toBe("RIFF");
    expect(speech.bytes.byteLength).toBe(48);
  });
});
