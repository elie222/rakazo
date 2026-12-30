// @vitest-environment ctrl-dom

import { deferred, flush } from "@rakazo/core/test-async";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { RpcClient } from "../query/rpc";
import { usePageSourceReader } from "./pages";

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it("drops a reading that lands after the page or its space has changed, and has no reader without a page", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const pending = deferred<{ value: unknown; asOf: string }>();
  const readSource = vi.fn(() => pending.promise);
  const rpc = { pages: { readSource } } as unknown as RpcClient;
  const late = deferred<{ value: unknown; asOf: string }>();
  const otherRead = vi
    .fn<() => Promise<{ value: unknown; asOf: string }>>()
    .mockResolvedValueOnce({ value: 2, asOf: "x" })
    .mockReturnValueOnce(late.promise);
  const other = { pages: { readSource: otherRead } } as unknown as RpcClient;
  let reader: ReturnType<typeof usePageSourceReader>;
  function Probe({ client, page }: { client: RpcClient; page?: { id: string; version: number } }) {
    reader = usePageSourceReader(client, page);
    return null;
  }
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<Probe client={rpc} />));
  expect(reader).toBeUndefined();

  await act(async () => root.render(<Probe client={rpc} page={{ id: "p1", version: 1 }} />));
  const first = reader!("sales");
  // The viewer opens another page, or another account's space, before the first answer arrives.
  await act(async () => root.render(<Probe client={other} page={{ id: "p2", version: 1 }} />));
  pending.resolve({ value: "Alice's numbers", asOf: "2026-10-31T12:00:00.000Z" });
  expect(await first).toEqual({ error: "failed" });
  expect(await reader!("sales")).toEqual({ value: 2, asOf: "x" });

  const last = reader!("sales");
  await act(async () => root.unmount());
  late.resolve({ value: 3, asOf: "x" });
  expect(await last).toEqual({ error: "failed" });
});

it("reads again on the server's signal, not while hidden or backing off, and stops following on unmount", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  type Frame = { type: "tick" | "heartbeat"; everySeconds?: number };
  const frames: Frame[] = [];
  let wake = deferred();
  let followed = 0;
  let stopped = false;
  const followSource = vi.fn(async (_input: unknown, options: { signal: AbortSignal }) => {
    followed += 1;
    options.signal.addEventListener("abort", () => {
      stopped = true;
      wake.resolve();
    });
    return (async function* () {
      while (!options.signal.aborted) {
        await wake.promise;
        wake = deferred();
        while (frames.length) yield frames.shift()!;
      }
    })();
  });
  let answer: { value: unknown } | { error: string } = { value: 1 };
  const readSource = vi.fn(async () => {
    if ("error" in answer) throw Object.assign(new Error("x"), { code: "PAGE_SOURCE_FAILED" });
    return { value: answer.value, asOf: "2026-10-31T12:00:00.000Z" };
  });
  const rpc = { pages: { readSource, followSource } } as unknown as RpcClient;
  let reader: ReturnType<typeof usePageSourceReader>;
  function Probe() {
    reader = usePageSourceReader(rpc, { id: "p1", version: 1, viewerSpaceId: "original" });
    return null;
  }
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<Probe />));
  const pushed: unknown[] = [];
  const tick = async (hidden = false) => {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
    frames.push({ type: "tick", everySeconds: 60 });
    wake.resolve();
    await act(async () => flush());
  };
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-31T12:00:00Z"));
  try {
    await act(async () => {
      await reader!("sales", (reading) => pushed.push(reading));
      await reader!("sales", (reading) => pushed.push(reading));
    });
    // One follow per source, and the page's own first read is not a signal.
    expect(followed).toBe(1);
    const bound = expect.objectContaining({ context: { spaceId: "original" } });
    expect(followSource).toHaveBeenCalledWith(expect.anything(), bound);
    expect(readSource).toHaveBeenCalledWith(expect.anything(), bound);
    expect(readSource).toHaveBeenCalledTimes(2);

    vi.setSystemTime(Date.now() + 60_000);
    await tick(true);
    expect(readSource).toHaveBeenCalledTimes(2);
    await tick(false);
    expect(readSource).toHaveBeenCalledTimes(3);
    expect(pushed.at(-1)).toMatchObject({ value: 1 });

    answer = { error: "failed" };
    vi.setSystemTime(Date.now() + 60_000);
    await tick();
    expect(readSource).toHaveBeenCalledTimes(4);
    expect(pushed.at(-1)).toEqual({ error: "failed" });
    // After one failure the next signal is skipped, the one after is read.
    vi.setSystemTime(Date.now() + 60_000);
    await tick();
    expect(readSource).toHaveBeenCalledTimes(4);
    vi.setSystemTime(Date.now() + 60_000);
    await tick();
    expect(readSource).toHaveBeenCalledTimes(5);
  } finally {
    vi.useRealTimers();
    Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
  }
  await act(async () => root.unmount());
  expect(stopped).toBe(true);
});
