import { describe, expect, it, vi } from "vitest";
import {
  isSandboxGoneError,
  SandboxPausedError,
} from "../../../computers/sandbox/sandbox-errors.js";
import {
  fakeDeadlineSignals,
  MachineRecords,
} from "../../../computers/sandbox/sandbox-test-support.js";
import type { Refusal } from "./cubicle-sandbox.test-support.js";
import { CubicleEmulator, emulatedCubicle, previewHost } from "./cubicle-sandbox.test-support.js";

const ctx = {
  operationId: "test",
  traceId: "test",
  spaceId: "space",
  userId: "user",
  botId: "bot",
  signal: new AbortController().signal,
};
const request = { botId: "bot", homePath: "/unused" };
const again = (id: string) => ({ ...request, providerRef: id, providerKind: "cubicle" as const });

async function started(emulator = new CubicleEmulator()) {
  const provider = emulatedCubicle(emulator).provider();
  const computer = await provider.provision(request, ctx);
  return { emulator, provider, computer, box: emulator.boxes.get(computer.id)! };
}

type Started = Awaited<ReturnType<typeof started>>;

async function run(
  { provider, computer }: Pick<Started, "provider" | "computer">,
  options: { argv?: string[]; timeoutMs?: number; cwd?: string; env?: Record<string, string> } = {},
  signal = ctx.signal,
) {
  const events = [];
  for await (const event of provider.execute(
    computer,
    { argv: ["sleep", "infinity"], timeoutMs: 60_000, ...options },
    { ...ctx, signal },
  ))
    events.push(event);
  return events;
}

/** Cancels a command once it runs. */
async function cancelled(test: Started) {
  test.emulator.hangs = (command) => command.includes("infinity");
  const controller = new AbortController();
  const finished = run(test, {}, controller.signal);
  setTimeout(() => controller.abort(), 20);
  return finished;
}

const refusing = (name: string, refusal: Refusal | Error) => (label: string) =>
  label === name ? refusal : undefined;

describe("Cubicle computer lifecycle", () => {
  it("starts a desktop computer with its home linked and its gateway public", async () => {
    const { emulator, provider, computer, box } = await started();
    expect(computer).toMatchObject({ kind: "cubicle", fresh: true, size: "standard" });
    expect(box).toMatchObject({
      baseImage: "debian-desktop",
      labels: { botId: "bot", rakazo: "computer" },
      pauseOnIdleSeconds: 10_800,
    });
    expect(emulator.commands[0]).toContain("ln -s");
    expect(box.previews).toEqual(new Map([[6100, true]]));
    const screen = await provider.connectScreen(computer, { view: "stream" }, ctx);
    expect(new URL(screen.url!).host).toBe(previewHost(computer.id));
  });

  it("closes the public address before it pauses, and opens it on the next start", async () => {
    const { emulator, provider, computer, box } = await started();
    await provider.stop(computer, ctx);
    expect(box).toMatchObject({ state: "paused", memorySaved: true });
    expect(box.previews.get(6100)).toBe(false);
    expect(emulator.requests.indexOf("PATCH previews 6100")).toBeLessThan(
      emulator.requests.indexOf("POST pause"),
    );
    const resumed = await provider.provision(again(computer.id), ctx);
    expect(resumed).toMatchObject({ id: computer.id, fresh: false });
    expect(box.state).toBe("running");
    expect(box.previews.get(6100)).toBe(true);
  });

  it("still pauses when the public address cannot be closed", async () => {
    const { emulator, provider, computer, box } = await started();
    emulator.refuses = refusing("PATCH previews 6100", { status: 500, code: "internal" });
    await provider.stop(computer, ctx);
    expect(box.state).toBe("paused");
  });

  it("shuts down without memory when stopping a computer that is not yet running, but keeps memory while pausing", async () => {
    const { emulator, provider, computer, box } = await started();
    box.state = "pausing";
    box.memorySaved = true;
    await provider.stop(computer, ctx);
    expect(box).toMatchObject({ state: "paused", memorySaved: true });
    expect(box.previews.get(6100)).toBe(false);

    box.state = "starting";
    box.memorySaved = false;
    await provider.stop(computer, ctx);
    expect(box).toMatchObject({ state: "paused", memorySaved: false });

    box.state = "running";
    let raced = false;
    emulator.refuses = (label) => {
      if (label !== "POST pause" || raced) return undefined;
      raced = true;
      return { status: 409, code: "conflict", reason: "box_not_running" };
    };
    await provider.stop(computer, ctx);
    expect(box).toMatchObject({ state: "paused", memorySaved: false });
  });

  it("closes a lingering public address when stopping an already-paused computer", async () => {
    const { provider, computer, box } = await started();
    box.state = "paused";
    box.memorySaved = true;
    expect(box.previews.get(6100)).toBe(true);
    await provider.stop(computer, ctx);
    expect(box.previews.get(6100)).toBe(false);
    expect(box).toMatchObject({ state: "paused", memorySaved: true });
  });

  it("leaves a paused computer paused until an explicit start", async () => {
    const { emulator, computer, box } = await started();
    box.state = "paused";
    const elsewhere = emulatedCubicle(emulator).provider();
    await expect(elsewhere.connectScreen(computer, { view: "stream" }, ctx)).rejects.toBeInstanceOf(
      SandboxPausedError,
    );
    expect(await elsewhere.isStopped(computer, ctx)).toBe(true);
    expect(box.state).toBe("paused");
    box.state = "pausing";
    expect(await elsewhere.isStopped(computer, ctx)).toBe(false);
  });

  it("reuses an open public preview on connectRunning without rotating it", async () => {
    const { emulator, computer, box } = await started();
    emulator.requests.length = 0;
    const elsewhere = emulatedCubicle(emulator).provider();
    const screen = await elsewhere.connectScreen(computer, { view: "stream" }, ctx);
    expect(new URL(screen.url!).host).toBe(previewHost(computer.id));
    expect(emulator.requests).not.toContain("POST previews");
    expect(box.previews.get(6100)).toBe(true);
  });

  it("starts from the disk when the saved memory cannot be resumed", async () => {
    const { emulator, provider, computer, box } = await started();
    await provider.stop(computer, ctx);
    emulator.startFails = true;
    await expect(provider.provision(again(computer.id), ctx)).resolves.toMatchObject({
      id: computer.id,
      fresh: false,
    });
    expect(emulator.requests).toContain("POST restart");
    expect(box.state).toBe("running");
  });

  it("replaces a computer deleted while starting", async () => {
    const { emulator, provider, computer } = await started();
    await provider.stop(computer, ctx);
    emulator.startDeletes = true;
    const replaced = await provider.provision(again(computer.id), ctx);
    expect(replaced.fresh).toBe(true);
    expect(replaced.id).not.toBe(computer.id);
  });

  it("deletes a new computer whose setup failed", async () => {
    const emulator = new CubicleEmulator();
    emulator.outcome = (command) =>
      command.includes("ln -s") ? { exitCode: 1, stderr: "permission denied\n" } : undefined;
    const provider = emulatedCubicle(emulator, new MachineRecords()).provider();
    await expect(provider.provision(request, ctx)).rejects.toThrow("permission denied");
    expect(emulator.boxes.size).toBe(0);
  });

  it("shuts a computer down while its delete has to wait", async () => {
    const { emulator, provider, computer } = await started();
    let refused = false;
    emulator.refuses = (label) => {
      if (label !== "DELETE" || refused) return undefined;
      refused = true;
      return { status: 409, code: "conflict", reason: "in_use" };
    };
    await provider.destroy(computer, ctx);
    expect(emulator.requests.filter((label) => /DELETE|pause/.test(label)).slice(0, 3)).toEqual([
      "DELETE",
      "POST pause",
      "DELETE",
    ]);
    expect(emulator.boxes.size).toBe(0);
  });

  it("replaces a deleted computer, but not one missing a file", async () => {
    const { emulator, provider, computer } = await started();
    await expect(provider.readFile(computer, "missing.txt", ctx)).rejects.toSatisfy(
      (error) => !isSandboxGoneError(error),
    );
    await provider.destroy(computer, ctx);
    await expect(provider.destroy(computer, ctx)).resolves.toBeUndefined();
    expect(await provider.isRunning(computer, ctx)).toBe(false);
    const replaced = await provider.provision(again(computer.id), ctx);
    expect(replaced.fresh).toBe(true);
    expect([...emulator.boxes.keys()]).toEqual([replaced.id]);
  });

  it("treats a computer that is being deleted as gone", async () => {
    const { provider, computer, box } = await started();
    box.state = "deleting";
    await expect(provider.isStopped(computer, ctx)).rejects.toSatisfy(isSandboxGoneError);
  });
});

describe("Cubicle commands", () => {
  it("keeps the command's text out of the record Cubicle stores", async () => {
    const test = await started();
    const events = await run(test, { argv: ["echo", "private words"] });
    expect(events).toEqual([
      { type: "stdout", data: "private words\n" },
      { type: "exit", code: 0 },
    ]);
    expect(JSON.stringify(test.emulator.recordedArgv)).not.toContain("private words");
  });

  it("sends commands past the env value or var limits as a file, and leaves none behind", async () => {
    const test = await started();
    const medium = "m".repeat(40_000);
    expect((await run(test, { argv: ["echo", medium] }))[0]).toEqual({
      type: "stdout",
      data: `${medium}\n`,
    });
    const long = "x".repeat(70_000);
    expect((await run(test, { argv: ["echo", long] }))[0]).toEqual({
      type: "stdout",
      data: `${long}\n`,
    });
    const manyVars = Object.fromEntries(Array.from({ length: 128 }, (_, i) => [`VAR_${i}`, "1"]));
    expect((await run(test, { argv: ["echo", "full-env"], env: manyVars }))[0]).toEqual({
      type: "stdout",
      data: "full-env\n",
    });
    expect([...test.box.files.keys()]).toEqual([]);
  });

  it("removes the temporary command file when start is refused, cwd is missing, or the command never started", async () => {
    const test = await started();
    const medium = "m".repeat(40_000);
    test.emulator.refuses = refusing("POST commands", { status: 400, code: "invalid_request" });
    await expect(run(test, { argv: ["echo", medium] })).rejects.toThrow("refused: invalid_request");
    expect([...test.box.files.keys()]).toEqual([]);
    test.emulator.refuses = () => undefined;
    test.emulator.outcome = (command) =>
      command.startsWith("[ -d") ? { exitCode: 1 } : { exitCode: 127 };
    await expect(run(test, { argv: ["echo", medium], cwd: "gone" })).rejects.toMatchObject({
      name: "SandboxCwdMissingError",
    });
    expect([...test.box.files.keys()]).toEqual([]);
    test.emulator.outcome = () => ({ state: "failed", failure: "dropped", startedAt: null });
    await expect(run(test, { argv: ["echo", medium] })).rejects.toThrow("Cubicle command failed");
    expect([...test.box.files.keys()]).toEqual([]);
  });

  it("ends a command at its deadline with exit 124", async () => {
    const test = await started();
    test.emulator.hangs = (command) => command.includes("infinity");
    const events = await run(test, { timeoutMs: 50 });
    expect(events.at(-1)).toEqual({ type: "exit", code: 124 });
    expect(test.box.state).toBe("running");
  });

  it("reports a stalled command past its margin as unresponsive after cancelling it", async () => {
    const test = await started();
    test.emulator.hangs = (command) => command.includes("infinity");
    test.emulator.stalls = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const deadlines = fakeDeadlineSignals();
    try {
      const pending = run(test, { timeoutMs: 1_000 });
      const settled = pending.then(
        () => undefined,
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(122_000);
      expect(await settled).toMatchObject({ name: "SandboxUnresponsiveError" });
      expect([...test.box.commands.values()].at(-1)!.state).toBe("cancelled");
    } finally {
      deadlines.mockRestore();
      vi.useRealTimers();
    }
  });

  it("cancels the remote command when the run is cancelled, and keeps its output", async () => {
    const test = await started();
    test.emulator.outcome = (command) =>
      command.includes("infinity") ? { stdout: "halfway\n" } : undefined;
    const events = await cancelled(test);
    expect(events).toContainEqual({ type: "stdout", data: "halfway\n" });
    expect(events.at(-1)).toEqual({ type: "exit", code: 130 });
    expect([...test.box.commands.values()].at(-1)!.state).toBe("cancelled");
    expect(test.box.state).toBe("running");
  });

  it("falls back to non-followed output reads when follow slots are rate-limited", async () => {
    const test = await started();
    test.emulator.refuses = refusing("GET commands stdout", {
      status: 429,
      code: "rate_limited",
    });
    const events = await run(test, { argv: ["echo", "via-fallback"] });
    expect(events).toEqual([
      { type: "stdout", data: "via-fallback\n" },
      { type: "exit", code: 0 },
    ]);
    expect(test.emulator.requests).toContain("GET commands stdout follow=false");
    expect(test.emulator.requests).not.toContain("POST commands cancel");
  });

  it("retries transient start and cancel failures before quarantining the computer", async () => {
    const test = await started();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      let startFails = 2;
      test.emulator.refuses = (label) => {
        if (label === "POST commands" && startFails-- > 0) return new Error("connection lost");
        return undefined;
      };
      const pending = run(test, { argv: ["echo", "recovered"] });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await pending).toEqual([
        { type: "stdout", data: "recovered\n" },
        { type: "exit", code: 0 },
      ]);
      expect(test.box.state).toBe("running");

      let cancelFails = 2;
      test.emulator.refuses = (label) => {
        if (label === "POST commands cancel" && cancelFails-- > 0)
          return new Error("connection lost");
        return undefined;
      };
      test.emulator.hangs = (command) => command.includes("infinity");
      const controller = new AbortController();
      const aborting = run(test, {}, controller.signal);
      await vi.advanceTimersByTimeAsync(50);
      controller.abort();
      await vi.advanceTimersByTimeAsync(2_000);
      expect((await aborting).at(-1)).toEqual({ type: "exit", code: 130 });
      expect(test.box.state).toBe("running");
    } finally {
      vi.useRealTimers();
    }
  });

  it("fences and shuts the computer down when a cancel cannot be confirmed", async () => {
    const test = await started();
    test.emulator.refuses = refusing("POST commands cancel", new Error("connection lost"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const pending = cancelled(test).then(
        () => undefined,
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await pending).toMatchObject({ name: "SandboxUnsafeStopError" });
      const { requests } = test.emulator;
      expect(requests.indexOf("fence")).toBeGreaterThan(-1);
      expect(requests.indexOf("fence")).toBeLessThan(requests.indexOf("POST pause"));
      expect(test.box).toMatchObject({ state: "paused", memorySaved: false });
      expect(test.box.previews.get(6100)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shuts the computer down only when a command without an answer may have started", async () => {
    const test = await started();
    test.emulator.refuses = refusing("POST commands", { status: 400, code: "invalid_request" });
    await expect(run(test)).rejects.toThrow("refused: invalid_request");
    expect(test.box.state).toBe("running");
    test.emulator.refuses = refusing("POST commands", { status: 503, code: "overloaded" });
    await expect(run(test)).rejects.toMatchObject({ name: "SandboxUnavailableError" });
    expect(test.box.state).toBe("running");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      test.emulator.refuses = refusing("POST commands", new Error("connection lost"));
      const pending = run(test).then(
        () => undefined,
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(65_000);
      expect(await pending).toMatchObject({ name: "SandboxUnsafeStopError" });
      expect(test.box.state).toBe("paused");
    } finally {
      vi.useRealTimers();
    }
  });

  it("names a missing working directory, and says when output was dropped", async () => {
    const test = await started();
    let missing = true;
    test.emulator.outcome = (command) =>
      command.startsWith("[ -d") ? { exitCode: missing ? 1 : 0 } : { exitCode: 127 };
    await expect(run(test, { cwd: "gone" })).rejects.toMatchObject({
      name: "SandboxCwdMissingError",
      workspace: "/home/user/rakazo-home",
    });
    expect(test.emulator.requests.join()).not.toContain("cancel");
    missing = false;
    expect(await run(test, { cwd: "there" })).toContainEqual({ type: "exit", code: 127 });
    test.emulator.outcome = (command) =>
      command.startsWith("[ -d") ? { exitCode: 1 } : { exitCode: 127, stderr: "its own error" };
    expect(await run(test, { cwd: "gone" })).toContainEqual({ type: "exit", code: 127 });
    test.emulator.outcome = () => ({ exitCode: 0, stdout: "part", outputTruncated: true });
    expect(await run(test)).toContainEqual({
      type: "stderr",
      data: "output past 64 MiB was dropped\n",
    });
  });

  it("lists and inspects files through the native files API without running shell commands", async () => {
    const { emulator, provider, computer } = await started();
    await provider.writeFile(
      computer,
      { path: "notes/hello.txt", content: new TextEncoder().encode("hi") },
      ctx,
    );
    const commandsBefore = emulator.commands.length;
    expect(await provider.listFiles(computer, "notes", ctx)).toEqual([
      { path: "notes/hello.txt", kind: "file", size: 2 },
    ]);
    expect(
      new TextDecoder().decode(
        await provider.readFile(computer, "notes/hello.txt", ctx, { maxBytes: 10 }),
      ),
    ).toBe("hi");
    expect(emulator.commands.length).toBe(commandsBefore);
    expect(emulator.requests).toContain("GET files list");
    expect(emulator.requests).toContain("GET files info");
  });
});

describe("Cubicle refusals", () => {
  it.each([
    [{ status: 429, code: "rate_limited" }, "SandboxRateLimitError"],
    [{ status: 403, code: "quota_exceeded" }, "SandboxRateLimitError"],
    [{ status: 403, code: "plan_required" }, "SandboxSizeUnavailableError"],
    [{ status: 402, code: "billing_required" }, "SandboxProviderAccountError"],
    [{ status: 401, code: "unauthorized" }, "SandboxProviderAccountError"],
    [{ status: 409, code: "conflict", reason: "box_busy" }, "SandboxUnavailableError"],
    [{ status: 409, code: "conflict", reason: "retry" }, "SandboxUnavailableError"],
    [{ status: 503, code: "capacity" }, "SandboxUnavailableError"],
    [{ status: 503, code: "overloaded" }, "SandboxUnavailableError"],
    [{ status: 500, code: "internal" }, "SandboxUnresponsiveError"],
    [new Error("connection lost"), "SandboxUnresponsiveError"],
  ])("reports %o on create as %s", async (refusal, name) => {
    const emulator = new CubicleEmulator();
    emulator.refuses = refusing("POST", refusal);
    const provider = emulatedCubicle(emulator).provider();
    await expect(provider.provision(request, ctx)).rejects.toMatchObject({ name });
  });

  it("keeps a file the computer may not write apart from a refused key", async () => {
    const { emulator, provider, computer } = await started();
    emulator.refuses = refusing("PUT files", { status: 403, code: "forbidden", errno: "EACCES" });
    await expect(
      provider.writeFile(computer, { path: "a", content: new Uint8Array(1) }, ctx),
    ).rejects.toMatchObject({ name: "CubicleApiError", detail: { errno: "EACCES" } });
  });
});

describe("Cubicle computer sizes", () => {
  it("moves a stopped computer to a larger size, and leaves a running one alone", async () => {
    const { provider, computer, box } = await started();
    const larger = { ...again(computer.id), size: "large" as const };
    await expect(provider.provision(larger, ctx)).resolves.toMatchObject({ size: "standard" });
    await provider.stop(computer, ctx);
    await expect(provider.provision(larger, ctx)).resolves.toMatchObject({
      id: computer.id,
      size: "large",
    });
    expect(box.state).toBe("running");
  });

  it("reports a size the computer cannot move to, which leaves it at its own", async () => {
    const { emulator, provider, computer, box } = await started();
    await provider.stop(computer, ctx);
    emulator.refuses = refusing("POST resize", { status: 503, code: "capacity" });
    await expect(
      provider.provision({ ...again(computer.id), size: "large" }, ctx),
    ).rejects.toMatchObject({ name: "SandboxSizeUnavailableError", reason: "not_offered" });
    box.size = "xlarge";
    await expect(
      provider.provision({ ...again(computer.id), size: "standard" }, ctx),
    ).rejects.toMatchObject({ name: "SandboxSizeUnavailableError", reason: "too_small" });
    await expect(provider.provision(again(computer.id), ctx)).resolves.toMatchObject({
      size: "xlarge",
    });
  });
});
