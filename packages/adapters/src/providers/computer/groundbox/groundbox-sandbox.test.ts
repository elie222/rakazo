import type { CommandRequest } from "@rakazo/adapter-kit";
import { SandboxRateLimitError } from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
import { describe, expect, it } from "vitest";
import { GroundboxApi } from "./groundbox-api.js";
import { GroundboxSandboxProvider } from "./groundbox-sandbox.js";
import { emulatedGroundbox, GroundboxEmulator } from "./groundbox-sandbox.test-support.js";

const ctx = {
  operationId: "test",
  traceId: "test",
  spaceId: "space",
  userId: "user",
  botId: "bot",
  signal: new AbortController().signal,
};
const request = { botId: "bot", homePath: "/unused" };

/** Runs a command to its end: its exit code and what it printed. */
async function run(
  provider: ReturnType<typeof emulatedGroundbox>["provider"],
  computer: Awaited<ReturnType<typeof started>>["computer"],
  request: CommandRequest,
  context = ctx,
) {
  let stdout = "";
  let code: number | undefined;
  for await (const event of provider.execute(computer, request, context)) {
    if (event.type === "stdout") stdout += event.data;
    if (event.type === "exit") code = event.code;
  }
  return { code, stdout };
}

async function started(emulator = new GroundboxEmulator()) {
  const { provider } = emulatedGroundbox(emulator);
  const computer = await provider.provision(request, ctx);
  await provider.prepare(computer, ctx);
  return { emulator, provider, computer };
}

describe("Groundbox computer backend", () => {
  it("starts each plan size at its vCPUs and memory, labeled with its bot", async () => {
    const emulator = new GroundboxEmulator();
    emulator.startingReads = 1;
    const { provider } = emulatedGroundbox(emulator);
    const standard = await provider.provision(request, ctx);
    const xlarge = await provider.provision({ ...request, botId: "other", size: "xlarge" }, ctx);
    expect(emulator.sandboxes.get(standard.providerRef)).toMatchObject({
      cpus: 4,
      memoryGb: 8,
      metadata: { botId: "bot", rakazo: "computer" },
    });
    expect(emulator.sandboxes.get(xlarge.providerRef)).toMatchObject({ cpus: 16, memoryGb: 32 });
  });

  it("keeps starting a new computer through a throttled status read", async () => {
    const emulator = new GroundboxEmulator();
    let throttled = 0;
    emulator.rateLimits = (request) => /^GET \/sandboxes\//.test(request) && throttled++ === 0;
    const { provider } = emulatedGroundbox(emulator);
    const computer = await provider.provision(request, ctx);
    expect(emulator.sandboxes.get(computer.providerRef)!.status).toBe("running");
  });

  it("sends a command's environment in the request, not on its command line", async () => {
    const { emulator, provider, computer } = await started();
    const events = [];
    for await (const event of provider.execute(
      computer,
      { argv: ["printenv", "FAKE_SECRET"], env: { FAKE_SECRET: "fake-value" } },
      ctx,
    ))
      events.push(event);
    expect(events).toEqual([
      { type: "stdout", data: "fake-value\n" },
      { type: "exit", code: 0 },
    ]);
    const exec = emulator.execs.at(-1)!;
    expect(exec.args.join(" ")).not.toContain("fake-value");
    expect(exec.env).toMatchObject({ FAKE_SECRET: "fake-value" });
  });

  it("reports a command past its deadline as exit 124 with its output", async () => {
    const { emulator, provider, computer } = await started();
    emulator.nextExec = async () => ({
      exit_code: -1,
      stdout: "partial\n",
      stderr: "",
      timed_out: true,
    });
    const result = await run(provider, computer, { argv: ["sleep", "100"], timeoutMs: 2_000 });
    expect(result).toEqual({ code: 124, stdout: "partial\n" });
  });

  it("ends a command when its caller aborts, by hanging up the request", async () => {
    const { emulator, computer, provider } = await started();
    const abort = new AbortController();
    const reached = deferred<AbortSignal>();
    emulator.nextExec = (signal) => {
      reached.resolve(signal!);
      return deferred<never>().promise;
    };
    const running = run(
      provider,
      computer,
      { argv: ["sleep", "100"] },
      { ...ctx, signal: abort.signal },
    );
    const request = await reached.promise;
    abort.abort();
    await expect(running).resolves.toMatchObject({ code: 130 });
    expect(request.aborted).toBe(true);
  });

  it("stops waiting for a signed-in key when the command is cancelled", async () => {
    const emulator = new GroundboxEmulator();
    let key: () => Promise<string> = async () => "gbx_test";
    const provider = new GroundboxSandboxProvider({ apiKey: () => key() }, emulator.fetch);
    const computer = await provider.provision(request, ctx);
    await provider.prepare(computer, ctx);
    key = () => deferred<string>().promise;
    const abort = new AbortController();
    abort.abort();
    const ran = await run(provider, computer, { argv: ["true"] }, { ...ctx, signal: abort.signal });
    expect(ran.code).toBe(130);
  });

  it("sends a screen opened after signing in again the new key", async () => {
    const emulator = new GroundboxEmulator();
    let current = "gbx_test";
    const provider = new GroundboxSandboxProvider({ apiKey: async () => current }, emulator.fetch);
    const computer = await provider.provision(request, ctx);
    await provider.prepare(computer, ctx);
    emulator.keys.add("gbx_again");
    current = "gbx_again";
    await run(provider, computer, { argv: ["true"] });
    const screen = await provider.connectScreen(computer, { view: "stream" }, ctx);
    expect(screen.headers).toEqual({ authorization: "Bearer gbx_again" });
  });

  it("resumes a computer that was still pausing when it is started", async () => {
    const { emulator, provider, computer } = await started();
    emulator.sandboxes.get(computer.providerRef)!.status = "pausing";
    const again = await provider.provision(
      { ...request, providerRef: computer.providerRef, providerKind: "groundbox" },
      ctx,
    );
    expect(again).toMatchObject({ providerRef: computer.providerRef, fresh: false });
    expect(emulator.requests).toContain(`POST /sandboxes/${computer.providerRef}/resume`);
  });

  it("sends a file over 32 MiB in parts, and it lands whole", async () => {
    const { emulator, provider, computer } = await started();
    const content = new Uint8Array(40 * 1024 * 1024).map((_, index) => index % 251);
    await provider.writeFile(computer, { path: "big.bin", content }, ctx);
    const parts = emulator.requests.filter((line) => /^PUT .*\/files$/.test(line));
    expect(parts).toHaveLength(3);
    expect(Buffer.from(await provider.readFile(computer, "big.bin", ctx)).equals(content)).toBe(
      true,
    );
  });

  it("reports a missing file without treating the computer as gone, however Groundbox words it", async () => {
    const { emulator, provider, computer } = await started();
    await expect(provider.readFile(computer, "missing.txt", ctx)).rejects.toThrow(/no such file/);
    emulator.missingFileMessage = "Not found";
    await expect(provider.readFile(computer, "missing.txt", ctx)).rejects.toThrow(/no such file/);
    const again = await provider.provision(
      { ...request, providerRef: computer.providerRef, providerKind: "groundbox" },
      ctx,
    );
    expect(again).toMatchObject({ providerRef: computer.providerRef, fresh: false });
  });

  it("serves the screen through an authenticated tunnel to the sandbox port", async () => {
    const { provider, computer } = await started();
    const screen = await provider.connectScreen(computer, { view: "stream" }, ctx);
    const url = new URL(screen.url!);
    expect(url.origin).toMatch(/^http:\/\/screen\.invalid:\d+$/);
    expect(screen.tunnel).toBe(
      `wss://api.groundbox.dev/v1/sandboxes/${computer.providerRef}/tcp/${url.port}`,
    );
    expect(screen.headers).toEqual({ authorization: "Bearer gbx_test" });
  });

  it("pauses on stop and resumes the same sandbox on the next start", async () => {
    const { emulator, provider, computer } = await started();
    await provider.stop(computer, ctx);
    expect(emulator.sandboxes.get(computer.providerRef)!.status).toBe("paused");
    const again = await provider.provision(
      { ...request, providerRef: computer.providerRef, providerKind: "groundbox" },
      ctx,
    );
    expect(again).toMatchObject({ providerRef: computer.providerRef, fresh: false });
    expect(emulator.requests).toContain(`POST /sandboxes/${computer.providerRef}/resume`);
  });

  it("replaces a sandbox Groundbox has ended", async () => {
    const { emulator, provider, computer } = await started();
    emulator.sandboxes.get(computer.providerRef)!.status = "stopped";
    const replaced = await provider.provision(
      { ...request, providerRef: computer.providerRef, providerKind: "groundbox" },
      ctx,
    );
    expect(replaced.fresh).toBe(true);
    expect(replaced.providerRef).not.toBe(computer.providerRef);
  });

  it("uses the API URL it is given, for the tunnel too", async () => {
    const api = new GroundboxApi("gbx_test", "http://localhost:8787/v1/");
    expect((await api.tunnel("sb_1")).url(6100)).toBe(
      "ws://localhost:8787/v1/sandboxes/sb_1/tcp/6100",
    );
  });

  it("runs on an account's signed-in key, read each time, for the screen too", async () => {
    const emulator = new GroundboxEmulator();
    let reads = 0;
    const provider = new GroundboxSandboxProvider(
      {
        apiKey: async () => {
          reads++;
          return "gbx_test";
        },
      },
      emulator.fetch,
    );
    const computer = await provider.provision(request, ctx);
    await provider.prepare(computer, ctx);
    const screen = await provider.connectScreen(computer, { view: "stream" }, ctx);
    expect(screen.headers).toEqual({ authorization: "Bearer gbx_test" });
    expect(reads).toBeGreaterThan(1);
  });

  it("asks for a shorter timeout where the account's sandboxes may live only a day", async () => {
    const emulator = new GroundboxEmulator();
    emulator.maxSandboxMinutes = 24 * 60;
    const { provider } = emulatedGroundbox(emulator);
    const computer = await provider.provision(request, ctx);
    expect(emulator.sandboxes.get(computer.providerRef)).toMatchObject({
      status: "running",
      timeoutMinutes: 24 * 60,
    });
  });

  it("says a card keeps a computer that has run as long as free credit allows", async () => {
    const { emulator, provider, computer } = await started();
    await provider.stop(computer, ctx);
    emulator.lifetimeEnded = true;
    await expect(
      provider.provision(
        { ...request, providerRef: computer.providerRef, providerKind: "groundbox" },
        ctx,
      ),
    ).rejects.toThrow(/Add a card at groundbox\.dev/);
  });

  it("reports Groundbox's rate limit with its wait", async () => {
    const emulator = new GroundboxEmulator();
    emulator.rateLimits = () => true;
    await expect(
      new GroundboxApi("gbx_test", undefined, emulator.fetch).sandbox("any"),
    ).rejects.toEqual(
      expect.objectContaining({ constructor: SandboxRateLimitError, retryAfterMs: 7_000 }),
    );
  });
});
