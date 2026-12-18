import type { ProcessEvent } from "@rakazo/adapter-kit";
import { SandboxUnresponsiveError } from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
import { afterEach, expect, it, vi } from "vitest";
import { provisionPrepared } from "../../../computers/sandbox/sandbox-test-support.js";
import { FakeWuyingDesktop } from "./wuying-sandbox.test-support.js";

afterEach(() => vi.useRealTimers());

async function setup(os: "win32" | "linux" = "linux") {
  const desktop = new FakeWuyingDesktop(os);
  const provider = desktop.provider();
  const ctx = {
    operationId: "op",
    traceId: "trace",
    spaceId: "space",
    userId: "user",
    runId: "render",
    signal: new AbortController().signal,
  };
  const computer = await provisionPrepared(provider, { botId: "bot", homePath: "/h" }, ctx);
  const events: ProcessEvent[] = [];
  const run = async () => {
    const request = { argv: ["blender", "-b", "scene.blend"], timeoutMs: 60_000 };
    for await (const event of provider.execute(computer, request, ctx)) events.push(event);
    return events;
  };
  const cancel = () => provider.cancelRunWork(computer, "computer", ctx.runId, ctx);
  const calls = (tool: string) => desktop.calls.filter((call) => call.tool === tool);
  return { desktop, run, cancel, events, calls };
}

it("delivers progress before the next piece and preserves UTF-8 across short final reads", async () => {
  vi.useFakeTimers();
  const { desktop, run, events } = await setup();
  const first = "x".repeat(32 * 1024 - 1);
  const output = `${first}渲染完毕`;
  desktop.background = { stdout: output, code: 0 };
  const answer = desktop.call.bind(desktop);
  const page = deferred<void>();
  vi.spyOn(desktop, "call").mockImplementation(async (tool, args) => {
    if (tool === "fs_read" && String(args.path).endsWith("stdout") && args.offset) {
      await page.promise;
      return answer(tool, { ...args, max_bytes: 2 });
    }
    return answer(tool, args);
  });
  const done = run();
  await vi.advanceTimersByTimeAsync(0);
  const streamed = events[0];
  page.resolve();
  await done;
  expect(streamed).toEqual({ type: "stdout", data: first });
  expect(events.flatMap((event) => (event.type === "stdout" ? [event.data] : [])).join("")).toBe(
    output,
  );
  expect(events.at(-1)).toEqual({ type: "exit", code: 0 });
});

it("retries only the missed read without repeating a launch or losing other output", async () => {
  vi.useFakeTimers();
  const { desktop, run, calls } = await setup("win32");
  desktop.background = { stdout: "frame 5", stderr: "warning", code: 7 };
  const answer = desktop.call.bind(desktop);
  let refused = false;
  vi.spyOn(desktop, "call").mockImplementation(async (tool, args) => {
    if (tool === "fs_read" && String(args.path).endsWith("stderr") && !refused) {
      refused = true;
      throw new SandboxUnresponsiveError("lost connection");
    }
    return answer(tool, args);
  });
  await Promise.all([
    expect(run()).resolves.toEqual([
      { type: "stdout", data: "frame 5" },
      { type: "stderr", data: "warning" },
      { type: "exit", code: 7 },
    ]),
    vi.advanceTimersByTimeAsync(3_000),
  ]);
  expect(calls("app_start")).toHaveLength(1);
  expect(calls("app_stop")).toHaveLength(0);
});

it.each(["timeout", "cancel"])(
  "interrupts a stuck gateway read on %s and stops only once",
  async (reason) => {
    vi.useFakeTimers();
    const { desktop, run, cancel, calls } = await setup();
    desktop.background = { stdout: "", code: null };
    const answer = desktop.call.bind(desktop);
    const blocked = deferred<never>();
    vi.spyOn(desktop, "call").mockImplementation((tool, args) =>
      tool === "fs_read" ? blocked.promise : answer(tool, args),
    );
    const pending = run();
    await vi.advanceTimersByTimeAsync(0);
    if (reason === "cancel") {
      await Promise.all([expect(pending).rejects.toHaveProperty("name", "AbortError"), cancel()]);
    } else {
      await vi.advanceTimersByTimeAsync(60_000);
      await expect(pending).resolves.toEqual([
        { type: "stderr", data: "command timed out" },
        { type: "exit", code: 124 },
      ]);
    }
    await cancel();
    expect(calls("app_stop")).toHaveLength(1);
    expect(calls("fs_delete")).toHaveLength(1);
  },
);

it("keeps the known exit status if the last render log stalls", async () => {
  vi.useFakeTimers();
  const { desktop, run, calls } = await setup("win32");
  desktop.background = { stdout: "finished", code: 7 };
  const answer = desktop.call.bind(desktop);
  const blocked = deferred<never>();
  vi.spyOn(desktop, "call").mockImplementation((tool, args) =>
    tool === "fs_read" && String(args.path).endsWith("stdout")
      ? blocked.promise
      : answer(tool, args),
  );
  const pending = run();
  await vi.advanceTimersByTimeAsync(60_000);
  expect((await pending).at(-1)).toEqual({ type: "exit", code: 7 });
  expect(calls("app_stop")).toHaveLength(0);
});

it("does not launch after a cancellation during script preparation", async () => {
  vi.useFakeTimers();
  const { desktop, run, calls, cancel } = await setup();
  const answer = desktop.call.bind(desktop);
  const writing = deferred<void>();
  vi.spyOn(desktop, "call").mockImplementation(async (tool, args) => {
    if (tool === "fs_write") await writing.promise;
    return answer(tool, args);
  });
  const pending = run();
  await vi.advanceTimersByTimeAsync(0);
  await cancel();
  writing.resolve();
  await expect(pending).rejects.toHaveProperty("name", "AbortError");
  expect(calls("app_start")).toHaveLength(0);
  expect(calls("fs_delete")).toHaveLength(1);
});

it("clears the run folder if the gateway refuses to launch the command", async () => {
  const { desktop, run, calls } = await setup();
  const answer = desktop.call.bind(desktop);
  vi.spyOn(desktop, "call").mockImplementation(async (tool, args) => {
    if (tool === "app_start") throw new Error("launch refused");
    return answer(tool, args);
  });
  await expect(run()).rejects.toThrow("launch refused");
  const dir = String(calls("fs_write")[0]?.args.path).replace(/\/run\.sh$/, "");
  expect(dir).toContain("/.runs/");
  expect(desktop.has(dir)).toBe(false);
  expect(calls("app_stop")).toHaveLength(0);
});
