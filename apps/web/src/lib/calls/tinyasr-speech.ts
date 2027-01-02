import type { TinyAsrEvent } from "@rakazo/core";
import {
  applyTinyAsrEvents,
  createTinyAsrTranscriptState,
  errorMessage,
  resolveTinyAsrTarget,
  TINYASR_SAMPLE_RATE,
} from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { downloadTinyAsrPack } from "./tinyasr-cache";
import type { TinyAsrWorkerRequest, TinyAsrWorkerResponse } from "./tinyasr-worker";

/** Minimal WASM module using a relaxed-SIMD instruction (`i8x16.relaxed_laneselect`). */
const RELAXED_SIMD_PROBE = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 15, 1, 13, 0, 253, 12, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 253, 12, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  253, 12, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 253, 178, 1, 11,
]);

let relaxedSimdSupported: boolean | undefined;

function supportsRelaxedSimd(): boolean {
  if (relaxedSimdSupported !== undefined) return relaxedSimdSupported;
  try {
    relaxedSimdSupported =
      typeof WebAssembly !== "undefined" && WebAssembly.validate(RELAXED_SIMD_PROBE);
  } catch {
    relaxedSimdSupported = false;
  }
  return relaxedSimdSupported;
}

function wasmAssetUrl(): string {
  const file = supportsRelaxedSimd() ? "tinyasr-relaxed.wasm" : "tinyasr.wasm";
  const base = typeof window !== "undefined" ? window.location.origin : "";
  return `${base}/tinyasr/${file}`;
}

export function tinyAsrSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof WebAssembly === "object" &&
    typeof Worker === "function" &&
    typeof DecompressionStream === "function" &&
    typeof navigator !== "undefined" &&
    typeof navigator.mediaDevices?.getUserMedia === "function"
  );
}

/** Linearly resamples mono float audio to 16 kHz when the AudioContext runs at another rate. */
export function resampleTo16k(input: Float32Array, inputRate: number): Float32Array {
  if (inputRate === TINYASR_SAMPLE_RATE || input.length === 0) return input;
  const ratio = inputRate / TINYASR_SAMPLE_RATE;
  const outputLength = Math.max(1, Math.round(input.length / ratio));
  const output = new Float32Array(outputLength);
  for (let i = 0; i < outputLength; i += 1) {
    const src = i * ratio;
    const lo = Math.floor(src);
    const hi = Math.min(lo + 1, input.length - 1);
    const frac = src - lo;
    output[i] = (input[lo] ?? 0) * (1 - frac) + (input[hi] ?? 0) * frac;
  }
  return output;
}

type WorkerClient = {
  worker: Worker;
  initialized: boolean;
  loadedFiles: Set<string>;
};

let sharedClient: WorkerClient | null = null;
let sharedEventListener: ((message: TinyAsrWorkerResponse) => void) | null = null;

function getOrCreateWorker(): WorkerClient {
  if (sharedClient) return sharedClient;
  const worker = new Worker(new URL("./tinyasr-worker.ts", import.meta.url), { type: "module" });
  worker.onmessage = (event: MessageEvent<TinyAsrWorkerResponse>) => {
    sharedEventListener?.(event.data);
  };
  sharedClient = { worker, initialized: false, loadedFiles: new Set() };
  return sharedClient;
}

function sendAndWait(
  client: WorkerClient,
  request: TinyAsrWorkerRequest,
  expectedType: TinyAsrWorkerResponse["type"],
  transfer?: Transferable[],
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const prev = sharedEventListener;
    const cleanup = () => {
      if (sharedEventListener === onMessage) sharedEventListener = prev;
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(new Error("aborted"));
    };
    const onMessage = (message: TinyAsrWorkerResponse) => {
      if (message.type === expectedType) {
        cleanup();
        resolve();
        return;
      }
      if (message.type === "error") {
        cleanup();
        reject(new Error(message.message));
        return;
      }
      prev?.(message);
    };
    sharedEventListener = onMessage;
    signal?.addEventListener("abort", onAbort, { once: true });
    client.worker.postMessage(request, transfer ?? []);
  });
}

function audioContextCtor(): (new (options?: AudioContextOptions) => AudioContext) | undefined {
  if (typeof AudioContext === "function") return AudioContext;
  if (typeof window === "undefined") return undefined;
  const host = window as Window & { webkitAudioContext?: typeof AudioContext };
  return host.webkitAudioContext;
}

/**
 * Web Speech-compatible recognizer backed by on-device TinyASR WebAssembly.
 * Works across browsers and Electron (macOS, Windows, Linux) without OS speech
 * services or a remote transcription server.
 */
export class TinyAsrSpeechRecognition {
  continuous = true;
  interimResults = true;
  lang = "";
  onresult:
    | ((event: {
        resultIndex: number;
        results: ArrayLike<ArrayLike<{ transcript: string }>>;
      }) => void)
    | null = null;
  onerror: ((event: { error?: string }) => void) | null = null;
  onend: (() => void) | null = null;

  private active = false;
  private stopping = false;
  private abortController: AbortController | null = null;
  private stream: MediaStream | null = null;
  private audioContext: AudioContext | null = null;
  private processor: ScriptProcessorNode | null = null;
  private transcriptState = createTinyAsrTranscriptState();

  start() {
    if (this.active) throw new Error("Speech recognition has already started.");
    const target = resolveTinyAsrTarget(this.lang || navigator.language || "en-US");
    if (!target) {
      queueMicrotask(() => {
        this.onerror?.({ error: "language-not-supported" });
        this.onend?.();
      });
      return;
    }
    this.active = true;
    this.stopping = false;
    this.transcriptState = createTinyAsrTranscriptState();
    const abort = new AbortController();
    this.abortController = abort;
    void this.run(target.pack.file, target.lang, abort.signal);
  }

  stop() {
    if (!this.active || this.stopping) return;
    // Nothing is captured yet, so there are no last words to wait for. A download
    // under way is left to finish for the next press.
    if (!this.processor || !sharedClient) {
      this.finish();
      return;
    }
    this.stopping = true;
    this.stopAudioCapture();
    sharedClient.worker.postMessage({ type: "stop" } satisfies TinyAsrWorkerRequest);
  }

  abort() {
    if (!this.active) return;
    this.abortController?.abort();
    this.abortController = null;
    this.stopAudioCapture();
    if (sharedClient) {
      sharedClient.worker.postMessage({ type: "abort" } satisfies TinyAsrWorkerRequest);
    }
    this.finish();
  }

  private async run(file: string, lang: string, signal: AbortSignal) {
    try {
      const client = getOrCreateWorker();
      if (!client.initialized || !client.loadedFiles.has(file)) {
        const { vad, model } = await downloadTinyAsrPack(file, undefined, signal);
        if (signal.aborted || !this.active) return;
        if (!client.initialized) {
          await sendAndWait(
            client,
            { type: "init", wasmUrl: wasmAssetUrl(), vad },
            "ready",
            [vad],
            signal,
          );
          client.initialized = true;
        }
        if (!client.loadedFiles.has(file)) {
          await sendAndWait(
            client,
            { type: "loadModel", file, buf: model },
            "loaded",
            [model],
            signal,
          );
          client.loadedFiles.add(file);
        }
      }
      if (signal.aborted || !this.active) return;

      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
        });
      } catch (error) {
        if (signal.aborted || !this.active) return;
        const denied = error instanceof Error && error.name === "NotAllowedError";
        this.fail(denied ? "not-allowed" : "audio-capture");
        return;
      }
      if (signal.aborted || !this.active) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      this.stream = stream;

      const Ctor = audioContextCtor();
      if (!Ctor) {
        this.fail("audio-capture");
        return;
      }
      const ctx = new Ctor({ sampleRate: TINYASR_SAMPLE_RATE });
      this.audioContext = ctx;
      if (ctx.state === "suspended") await ctx.resume();
      if (signal.aborted || !this.active) return;

      await sendAndWait(client, { type: "start", file, lang }, "started", undefined, signal);
      if (signal.aborted || !this.active) return;

      sharedEventListener = (message) => {
        if (!this.active) return;
        if (message.type === "events") {
          this.handleEvents(message.events);
        } else if (message.type === "stopped") {
          this.finish();
        } else if (message.type === "error") {
          this.fail("service-not-allowed");
        }
      };

      const source = ctx.createMediaStreamSource(stream);
      // 4096 frames at 16 kHz = 256 ms chunks; ScriptProcessorNode works in all browsers/Electron without separate worklet bundling.
      const processor = ctx.createScriptProcessor(4096, 1, 1);
      const silence = ctx.createGain();
      silence.gain.value = 0;
      this.processor = processor;
      processor.onaudioprocess = (audioEvent) => {
        if (!this.active || this.stopping) return;
        const raw = audioEvent.inputBuffer.getChannelData(0);
        const pcm = resampleTo16k(new Float32Array(raw), ctx.sampleRate);
        client.worker.postMessage({ type: "audio", pcm } satisfies TinyAsrWorkerRequest, [
          pcm.buffer,
        ]);
      };
      source.connect(processor);
      processor.connect(silence);
      silence.connect(ctx.destination);
    } catch (error) {
      if (signal.aborted || !this.active) return;
      const msg = errorMessage(error, "");
      this.fail(msg === "aborted" ? "aborted" : "service-not-allowed");
    }
  }

  private handleEvents(events: TinyAsrEvent[]) {
    const { text } = applyTinyAsrEvents(this.transcriptState, events);
    if (!text) return;
    this.onresult?.({ resultIndex: 0, results: [[{ transcript: text }]] });
  }

  private stopAudioCapture() {
    if (this.processor) {
      this.processor.onaudioprocess = null;
      try {
        this.processor.disconnect();
      } catch {
        // already disconnected
      }
      this.processor = null;
    }
    if (this.audioContext) {
      void bestEffort("close TinyASR audio context", this.audioContext.close());
      this.audioContext = null;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) track.stop();
      this.stream = null;
    }
  }

  private fail(code: string) {
    this.stopAudioCapture();
    const onerror = this.onerror;
    const onend = this.onend;
    this.active = false;
    this.stopping = false;
    this.abortController = null;
    sharedEventListener = null;
    onerror?.({ error: code });
    onend?.();
  }

  private finish() {
    this.stopAudioCapture();
    const onend = this.onend;
    this.active = false;
    this.stopping = false;
    this.abortController = null;
    sharedEventListener = null;
    onend?.();
  }
}
