/// <reference lib="webworker" />

import type { TinyAsrEvent } from "@rakazo/core";
import { errorMessage } from "@rakazo/core";

type TinyAsrWasmExports = {
  memory: WebAssembly.Memory;
  tinyasr_alloc(size: number): number;
  tinyasr_dealloc(ptr: number, size: number): void;
  tinyasr_clock(): number;
  tinyasr_load(
    asr: number,
    asrLen: number,
    vad: number,
    vadLen: number,
    err: number,
    errLen: number,
  ): number;
  tinyasr_free(models: number): void;
  tinyasr_session_new(
    models: number,
    lang: number,
    clock: number,
    beam: number,
    lowCpu: number,
    err: number,
    errLen: number,
  ): number;
  tinyasr_session_push(session: number, pcm: number, len: number): number;
  tinyasr_session_finish(session: number): number;
  tinyasr_session_free(session: number): void;
};

export type TinyAsrWorkerRequest =
  | { type: "init"; wasmUrl: string; vad: ArrayBuffer }
  | { type: "loadModel"; file: string; buf: ArrayBuffer }
  | { type: "start"; file: string; lang: string }
  | { type: "audio"; pcm: Float32Array }
  | { type: "stop" }
  | { type: "abort" };

export type TinyAsrWorkerResponse =
  | { type: "ready" }
  | { type: "loaded"; file: string }
  | { type: "started" }
  | { type: "events"; events: TinyAsrEvent[] }
  | { type: "stopped" }
  | { type: "error"; message: string };

const BEAM_WIDTH = 4;
const decoder = new TextDecoder();
const encoder = new TextEncoder();

let exports_: TinyAsrWasmExports | null = null;
let vadBytes: Uint8Array | null = null;
const loadedModels = new Map<string, number>();
let activeSession = 0;

function readCString(ptr: number): string {
  if (!ptr || !exports_) return "";
  const bytes = new Uint8Array(exports_.memory.buffer);
  let end = ptr;
  while (bytes[end] !== 0) end += 1;
  return decoder.decode(bytes.subarray(ptr, end));
}

function writeBytes(data: Uint8Array): number {
  if (!exports_) throw new Error("TinyASR engine is not initialized.");
  const ptr = exports_.tinyasr_alloc(data.byteLength);
  new Uint8Array(exports_.memory.buffer, ptr, data.byteLength).set(data);
  return ptr;
}

function writeCString(text: string): { ptr: number; size: number } {
  const encoded = encoder.encode(`${text}\0`);
  return { ptr: writeBytes(encoded), size: encoded.byteLength };
}

function parseEvents(ptr: number): TinyAsrEvent[] {
  const raw = readCString(ptr);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as TinyAsrEvent[]) : [];
  } catch {
    return [];
  }
}

function post(message: TinyAsrWorkerResponse) {
  self.postMessage(message);
}

function finishSession(emitEvents: boolean) {
  if (!activeSession || !exports_) return;
  const session = activeSession;
  activeSession = 0;
  try {
    if (emitEvents) {
      const events = parseEvents(exports_.tinyasr_session_finish(session));
      if (events.length > 0) post({ type: "events", events });
    }
  } finally {
    exports_.tinyasr_session_free(session);
  }
}

function isTinyAsrWasmExports(value: WebAssembly.Exports): value is TinyAsrWasmExports {
  return (
    value.memory instanceof WebAssembly.Memory &&
    typeof value.tinyasr_alloc === "function" &&
    typeof value.tinyasr_dealloc === "function" &&
    typeof value.tinyasr_clock === "function" &&
    typeof value.tinyasr_load === "function" &&
    typeof value.tinyasr_free === "function" &&
    typeof value.tinyasr_session_new === "function" &&
    typeof value.tinyasr_session_push === "function" &&
    typeof value.tinyasr_session_finish === "function" &&
    typeof value.tinyasr_session_free === "function"
  );
}

self.onmessage = async (event: MessageEvent<TinyAsrWorkerRequest>) => {
  const message = event.data;
  try {
    if (message.type === "init") {
      vadBytes = new Uint8Array(message.vad);
      if (!exports_) {
        const response = await fetch(message.wasmUrl);
        if (!response.ok) {
          throw new Error(`Could not load TinyASR runtime (${response.status}).`);
        }
        const bytes = await response.arrayBuffer();
        const instance = await WebAssembly.instantiate(bytes, {
          env: { now: () => performance.now() / 1000 },
        });
        if (!isTinyAsrWasmExports(instance.instance.exports)) {
          throw new Error("TinyASR WebAssembly exports are incompatible.");
        }
        // A second init may have finished first; a loaded model belongs to that engine.
        exports_ ??= instance.instance.exports;
      }
      post({ type: "ready" });
      return;
    }

    if (!exports_) throw new Error("TinyASR engine is not initialized.");

    if (message.type === "loadModel") {
      if (loadedModels.has(message.file)) {
        post({ type: "loaded", file: message.file });
        return;
      }
      if (!vadBytes) throw new Error("TinyASR VAD model is missing.");
      const asrBytes = new Uint8Array(message.buf);
      const asrPtr = writeBytes(asrBytes);
      const vadPtr = writeBytes(vadBytes);
      const errPtr = exports_.tinyasr_alloc(512);
      try {
        const handle = exports_.tinyasr_load(
          asrPtr,
          asrBytes.byteLength,
          vadPtr,
          vadBytes.byteLength,
          errPtr,
          512,
        );
        if (!handle) {
          throw new Error(readCString(errPtr) || "Could not load TinyASR model.");
        }
        loadedModels.set(message.file, handle);
      } finally {
        exports_.tinyasr_dealloc(asrPtr, asrBytes.byteLength);
        exports_.tinyasr_dealloc(vadPtr, vadBytes.byteLength);
        exports_.tinyasr_dealloc(errPtr, 512);
      }
      post({ type: "loaded", file: message.file });
      return;
    }

    if (message.type === "start") {
      finishSession(false);
      const model = loadedModels.get(message.file);
      if (!model) throw new Error(`TinyASR model ${message.file} is not loaded.`);
      const lang = writeCString(message.lang);
      const errPtr = exports_.tinyasr_alloc(512);
      try {
        const session = exports_.tinyasr_session_new(
          model,
          lang.ptr,
          exports_.tinyasr_clock(),
          BEAM_WIDTH,
          0,
          errPtr,
          512,
        );
        if (!session) {
          throw new Error(readCString(errPtr) || "Could not start TinyASR recognition.");
        }
        activeSession = session;
      } finally {
        exports_.tinyasr_dealloc(lang.ptr, lang.size);
        exports_.tinyasr_dealloc(errPtr, 512);
      }
      post({ type: "started" });
      return;
    }

    if (message.type === "audio") {
      if (!activeSession) return;
      const pcm = message.pcm;
      const byteLength = pcm.length * 4;
      const ptr = exports_.tinyasr_alloc(byteLength);
      try {
        new Float32Array(exports_.memory.buffer, ptr, pcm.length).set(pcm);
        const events = parseEvents(exports_.tinyasr_session_push(activeSession, ptr, pcm.length));
        if (events.length > 0) post({ type: "events", events });
      } finally {
        exports_.tinyasr_dealloc(ptr, byteLength);
      }
      return;
    }

    if (message.type === "stop") {
      finishSession(true);
      post({ type: "stopped" });
      return;
    }

    if (message.type === "abort") {
      finishSession(false);
      post({ type: "stopped" });
    }
  } catch (error) {
    post({
      type: "error",
      message: errorMessage(error, "TinyASR recognition failed."),
    });
  }
};
