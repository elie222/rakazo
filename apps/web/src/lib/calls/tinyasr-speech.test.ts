import { deferred, flush } from "@rakazo/core/test-async";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resampleTo16k } from "./tinyasr-speech";
import type { TinyAsrWorkerRequest, TinyAsrWorkerResponse } from "./tinyasr-worker";

const downloadTinyAsrPack = vi.hoisted(() => vi.fn());
vi.mock("./tinyasr-cache", () => ({ downloadTinyAsrPack }));

afterEach(() => vi.unstubAllGlobals());

describe("resampleTo16k", () => {
  it("returns the same buffer when already 16 kHz", () => {
    const input = new Float32Array([0.1, 0.2, 0.3, 0.4]);
    expect(resampleTo16k(input, 16_000)).toBe(input);
  });

  it("downsamples 48 kHz audio by 3x", () => {
    const input = new Float32Array(480);
    for (let i = 0; i < input.length; i += 1) input[i] = Math.sin((2 * Math.PI * i) / 48);
    const out = resampleTo16k(input, 48_000);
    expect(out.length).toBe(160);
    expect(out[0]).toBeCloseTo(input[0] ?? 0, 4);
  });
});

type Stage = "download" | "init" | "loadModel" | "getUserMedia" | "start";

/** Starts a recognizer whose worker, model and microphone stall at `stage`. */
async function startRecognizer(stage?: Stage) {
  const gate = deferred();
  const reach = (at: Stage) => (at === stage ? gate.promise : Promise.resolve());
  const track = { stop: vi.fn() };
  const getUserMedia = vi.fn(async () => {
    await reach("getUserMedia");
    return { getTracks: () => [track] };
  });
  const createScriptProcessor = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }));
  let receive: (message: TinyAsrWorkerResponse) => void = () => {};
  vi.stubGlobal(
    "Worker",
    class {
      onmessage: ((event: { data: TinyAsrWorkerResponse }) => void) | null = null;
      constructor() {
        receive = (data) => this.onmessage?.({ data });
      }
      postMessage({ type }: TinyAsrWorkerRequest) {
        if (type === "init") void reach(type).then(() => receive({ type: "ready" }));
        if (type === "loadModel") {
          void reach(type).then(() => receive({ type: "loaded", file: "model" }));
        }
        if (type === "start") void reach(type).then(() => receive({ type: "started" }));
      }
    },
  );
  vi.stubGlobal("navigator", { language: "en-US", mediaDevices: { getUserMedia } });
  vi.stubGlobal(
    "AudioContext",
    class {
      state = "running";
      sampleRate = 16_000;
      createScriptProcessor = createScriptProcessor;
      createMediaStreamSource = () => ({ connect: vi.fn() });
      createGain = () => ({ gain: { value: 1 }, connect: vi.fn() });
      close = async () => {};
    },
  );
  downloadTinyAsrPack.mockImplementation(async () => {
    await reach("download");
    return { vad: new ArrayBuffer(1), model: new ArrayBuffer(1) };
  });
  // The worker is shared by the module, so each case needs a fresh copy.
  vi.resetModules();
  const { TinyAsrSpeechRecognition } = await import("./tinyasr-speech");
  const recognition = new TinyAsrSpeechRecognition();
  const onend = vi.fn();
  const onerror = vi.fn();
  const onresult = vi.fn();
  Object.assign(recognition, { onend, onerror, onresult });
  recognition.start();
  await flush();
  return {
    recognition,
    gate,
    receive: (message: TinyAsrWorkerResponse) => receive(message),
    getUserMedia,
    createScriptProcessor,
    track,
    onend,
    onerror,
    onresult,
  };
}

describe("TinyAsrSpeechRecognition.stop", () => {
  it.each<Stage>(["download", "init", "loadModel", "getUserMedia", "start"])(
    "ends at once and leaves the microphone off when stopped during %s",
    async (stage) => {
      const session = await startRecognizer(stage);
      session.recognition.stop();
      expect(session.onend).toHaveBeenCalledOnce();

      session.gate.resolve();
      await flush();

      const micOpened = stage === "getUserMedia" || stage === "start";
      expect(session.getUserMedia).toHaveBeenCalledTimes(micOpened ? 1 : 0);
      expect(session.track.stop).toHaveBeenCalledTimes(micOpened ? 1 : 0);
      expect(session.createScriptProcessor).not.toHaveBeenCalled();
      expect(session.onend).toHaveBeenCalledOnce();
      expect(session.onerror).not.toHaveBeenCalled();
    },
  );

  it("waits for the last words when stopped after capture starts", async () => {
    const session = await startRecognizer();
    session.recognition.stop();
    expect(session.track.stop).toHaveBeenCalledOnce();
    expect(session.onend).not.toHaveBeenCalled();

    session.receive({
      type: "events",
      events: [{ type: "commit", words: [{ text: "last words" }] }],
    });
    session.receive({ type: "stopped" });

    expect(session.onresult).toHaveBeenCalledOnce();
    expect(session.onend).toHaveBeenCalledOnce();
  });
});
