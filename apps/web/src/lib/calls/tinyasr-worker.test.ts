import { deferred } from "@rakazo/core/test-async";
import { afterEach, expect, it, vi } from "vitest";
import type { TinyAsrWorkerRequest } from "./tinyasr-worker";

afterEach(() => vi.unstubAllGlobals());

function engine() {
  return {
    memory: new WebAssembly.Memory({ initial: 1 }),
    tinyasr_alloc: () => 8,
    tinyasr_dealloc: () => {},
    tinyasr_clock: () => 0,
    tinyasr_load: () => 1,
    tinyasr_free: () => {},
    tinyasr_session_new: vi.fn(() => 1),
    tinyasr_session_push: () => 0,
    tinyasr_session_finish: () => 0,
    tinyasr_session_free: () => {},
  };
}

it("keeps the loaded model's engine when a second init finishes later", async () => {
  const first = engine();
  const second = engine();
  const instances = [deferred<object>(), deferred<object>()];
  const pending = instances.map((instance) => instance.promise);
  vi.stubGlobal("WebAssembly", {
    Memory: WebAssembly.Memory,
    instantiate: () => pending.shift(),
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response()),
  );
  const scope = {
    postMessage: vi.fn(),
    onmessage: async (_event: { data: TinyAsrWorkerRequest }) => {},
  };
  vi.stubGlobal("self", scope);
  await import("./tinyasr-worker");
  const send = (data: TinyAsrWorkerRequest) => scope.onmessage({ data });
  const init = () => send({ type: "init", wasmUrl: "tinyasr.wasm", vad: new ArrayBuffer(1) });

  const inits = [init(), init()];
  instances[0]?.resolve({ instance: { exports: first } });
  await inits[0];
  await send({ type: "loadModel", file: "model", buf: new ArrayBuffer(1) });
  instances[1]?.resolve({ instance: { exports: second } });
  await inits[1];
  await send({ type: "start", file: "model", lang: "en" });

  expect(first.tinyasr_session_new).toHaveBeenCalledOnce();
  expect(second.tinyasr_session_new).not.toHaveBeenCalled();
  expect(scope.postMessage).toHaveBeenLastCalledWith({ type: "started" });
});
