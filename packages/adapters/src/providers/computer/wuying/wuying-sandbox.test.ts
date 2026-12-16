import { createHash } from "node:crypto";
import type * as TimersPromises from "node:timers/promises";
import type { ComputerRef, ProcessEvent } from "@rakazo/adapter-kit";
import {
  SandboxFileTooLargeError,
  SandboxUnresponsiveError,
  WorkspaceTooLargeError,
} from "@rakazo/adapter-kit";
import { deferred, flush } from "@rakazo/core/test-async";
import { describe, expect, it, vi } from "vitest";
import {
  isSandboxGoneError,
  sandboxNotFoundError,
} from "../../../computers/sandbox/sandbox-errors.js";
import {
  assertSandboxReadLimit,
  assertSandboxWorkspaceContract,
  provisionPrepared,
} from "../../../computers/sandbox/sandbox-test-support.js";
import { psLiteral, quoteWindowsArgument, windowsKeyChord } from "./wuying-platform.js";
import { FAKE_PROFILE, FakeWuyingDesktop } from "./wuying-sandbox.test-support.js";

// Power polling advances a virtual clock, so start and stop tests run instantly.
vi.mock("node:timers/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof TimersPromises>()),
  setTimeout: async () => undefined,
}));

const ctx = {
  operationId: "1",
  traceId: "1",
  spaceId: "w",
  userId: "u",
  signal: new AbortController().signal,
};

async function run(desktop: FakeWuyingDesktop, computer: ComputerRef, argv: string[]) {
  const events: ProcessEvent[] = [];
  // Within the gateway's one-minute call, a command runs through process_exec.
  for await (const event of desktop.provider().execute(computer, { argv, timeoutMs: 30_000 }, ctx))
    events.push(event);
  return events;
}

describe("WuyingSandboxProvider", () => {
  it("meets the shared workspace contract", async () => {
    const desktop = new FakeWuyingDesktop();
    const provider = desktop.provider();
    const computer = await provisionPrepared(provider, { botId: "portable", homePath: "/h" }, ctx);
    await assertSandboxWorkspaceContract(provider, computer, ctx);
  });

  it("enforces a read's size limit when the gateway leaves the file's size out", async () => {
    const desktop = new FakeWuyingDesktop();
    desktop.omitReadSize = true;
    const provider = desktop.provider();
    const computer = await provisionPrepared(provider, { botId: "portable", homePath: "/h" }, ctx);
    const note = { path: "notes/result.txt", content: new TextEncoder().encode("portable") };
    await provider.writeFile(computer, note, ctx);
    await assertSandboxReadLimit(provider, computer, ctx, note);
  });

  it("keeps each computer's home in its own folder under the user profile", async () => {
    const desktop = new FakeWuyingDesktop();
    const provider = desktop.provider();
    const computer = await provisionPrepared(provider, { botId: "bot-a", homePath: "/h" }, ctx);
    expect(computer).toMatchObject({ kind: "wuying", providerRef: "ecd-fake", fresh: true });
    expect(desktop.has(`${FAKE_PROFILE}\\rakazo\\bot-a`)).toBe(true);
    expect(await provider.environment(computer, ctx)).toEqual({
      platform: "win32",
      home: `${FAKE_PROFILE}\\rakazo\\bot-a`,
      shell: "powershell.exe",
    });
    const again = await provider.provision({ botId: "bot-a", homePath: "/h" }, ctx);
    expect(again.fresh).toBe(false);
    await expect(provider.listFiles(computer, "../bot-b", ctx)).rejects.toThrow("escapes");
    await expect(provider.provision({ botId: "a/../b", homePath: "/h" }, ctx)).rejects.toThrow();
  });

  it("starts a stopped desktop, and stops it only when no other computer still uses it", async () => {
    const desktop = new FakeWuyingDesktop();
    desktop.status = "Stopped";
    const computer = await desktop.provider().provision({ botId: "bot", homePath: "/h" }, ctx);
    expect(computer.started).toBe(true);
    expect(desktop.control).toEqual(["start"]);
    await desktop.provider("ecd-fake", async () => true).stop(computer, ctx);
    expect(desktop.status).toBe("Running");
    await desktop.provider("ecd-fake", async () => false).stop(computer, ctx);
    expect(desktop.status).toBe("Stopped");
    expect(desktop.control).toEqual(["start", "stop"]);
    // Another computer started on it while it powered off.
    desktop.status = "Running";
    const uses = [false, true];
    await desktop.provider("ecd-fake", async () => uses.shift() ?? true).stop(computer, ctx);
    expect(desktop.status).toBe("Running");
    expect(desktop.control).toEqual(["start", "stop", "stop", "start"]);
  });

  it("probes the gateway again after a previously used desktop wakes up", async () => {
    vi.useFakeTimers();
    try {
      const desktop = new FakeWuyingDesktop();
      const provider = desktop.provider();
      const request = { botId: "bot", homePath: "/h" };
      await provisionPrepared(provider, request, ctx);
      // The desktop was stopped outside the app. Its old home should still be there.
      desktop.status = "Stopped";
      desktop.gatewayDownCalls = 1;
      const waking = expect(provider.provision(request, ctx)).resolves.toMatchObject({
        started: true,
        fresh: false,
      });
      await vi.advanceTimersByTimeAsync(3_000);
      await waking;
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["isStopped", "isRunning"] as const)(
    "forgets the previous session when %s observes an external stop",
    async (check) => {
      vi.useFakeTimers();
      try {
        const desktop = new FakeWuyingDesktop();
        const provider = desktop.provider();
        const request = { botId: "bot", homePath: "/h" };
        const computer = await provisionPrepared(provider, request, ctx);
        desktop.status = "Stopped";
        expect(await provider[check](computer, ctx)).toBe(check === "isStopped");
        desktop.status = "Running";
        desktop.gatewayDownCalls = 1;
        const waking = provider.provision(request, ctx);
        await Promise.all([
          expect(waking).resolves.toMatchObject({ started: false, fresh: false }),
          vi.advanceTimersByTimeAsync(3_000),
        ]);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("waits for the gateway a freshly started desktop brings up after it reports Running", async () => {
    vi.useFakeTimers();
    try {
      const desktop = new FakeWuyingDesktop();
      desktop.status = "Stopped";
      desktop.gatewayDownCalls = 3;
      const provisioned = desktop.provider().provision({ botId: "bot", homePath: "/h" }, ctx);
      await vi.advanceTimersByTimeAsync(9_000);
      expect((await provisioned).started).toBe(true);
      expect(desktop.gatewayDownCalls).toBe(0);

      // Powered on, its MCP service is refused by the gateway for longer than a minute.
      const slow = new FakeWuyingDesktop();
      slow.status = "Stopped";
      slow.gatewayRefusedCalls = 25;
      const late = slow.provider().provision({ botId: "bot", homePath: "/h" }, ctx);
      await vi.advanceTimersByTimeAsync(80_000);
      expect((await late).started).toBe(true);

      const down = new FakeWuyingDesktop();
      down.gatewayDownCalls = Number.POSITIVE_INFINITY;
      const failed = expect(
        down.provider().provision({ botId: "bot", homePath: "/h" }, ctx),
      ).rejects.toThrow("The computer gateway could not be reached");
      await vi.advanceTimersByTimeAsync(33_000);
      await failed;
    } finally {
      vi.useRealTimers();
    }
  });

  it("writes a large file in pieces and joins them on the computer", async () => {
    const desktop = new FakeWuyingDesktop();
    const provider = desktop.provider();
    const computer = await provisionPrepared(provider, { botId: "bot", homePath: "/h" }, ctx);
    const scripts: string[] = [];
    desktop.exec = (args) => {
      scripts.push(String((args.args as string[]).at(-1)));
      return { status: "completed", exit_code: 0, stdout: "", stderr: "" };
    };
    desktop.calls.length = 0;
    // 600 KiB: four pieces of at most 192 KiB, each its own gateway call.
    const content = new Uint8Array(600 * 1024).fill(7);
    await provider.writeFile(computer, { path: "out/big.bin", content }, ctx);
    const writes = desktop.calls
      .filter((call) => call.tool === "fs_write")
      .map((call) => ({
        name: String(call.args.path).split("\\").pop() ?? "",
        size: Buffer.from(String(call.args.data), "base64").byteLength,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
    // Each write names its own pieces, so two writes of one file never share them.
    const stem = /^big\.bin\.[0-9a-f]{8}/.exec(writes[0]?.name ?? "")?.[0];
    expect(writes).toEqual([
      { name: `${stem}.part0`, size: 192 * 1024 },
      { name: `${stem}.part1`, size: 192 * 1024 },
      { name: `${stem}.part2`, size: 192 * 1024 },
      { name: `${stem}.part3`, size: 24 * 1024 },
    ]);
    // Joined in order beside the target, checked whole, then moved over it.
    expect(scripts[0]).toContain("$i -lt 4");
    expect(scripts[0]).toContain(`-ne '${createHash("sha256").update(content).digest("hex")}'`);
    expect(scripts[0]).toMatch(/\[IO\.File\]::Move\('[^']+\.joined', '[^']+\\big\.bin'\)$/);
    expect(scripts[1]).toMatch(/^for \(\$i = 0; \$i -lt 4; .*Remove-Item/);
    // A file other than an attachment never looks in Downloads.
    expect(scripts.some((script) => script.includes("Downloads"))).toBe(false);
  });

  it("writes a small file in one call", async () => {
    const desktop = new FakeWuyingDesktop();
    const provider = desktop.provider();
    const computer = await provisionPrepared(provider, { botId: "bot", homePath: "/h" }, ctx);
    desktop.calls.length = 0;
    await provider.writeFile(
      computer,
      { path: "notes/a.txt", content: new TextEncoder().encode("hello") },
      ctx,
    );
    expect(desktop.calls.filter((call) => call.tool === "fs_write")).toHaveLength(1);
    expect(desktop.calls.some((call) => call.tool === "process_exec")).toBe(false);
  });

  it("sends a piece again when the gateway drops it", async () => {
    const desktop = new FakeWuyingDesktop();
    const provider = desktop.provider();
    const computer = await provisionPrepared(provider, { botId: "bot", homePath: "/h" }, ctx);
    desktop.exec = () => ({ status: "completed", exit_code: 0, stdout: "", stderr: "" });
    const call = desktop.call.bind(desktop);
    let drops = 1;
    const sent: string[] = [];
    desktop.call = async (tool, args) => {
      if (tool === "fs_write") {
        sent.push(String(args.path).split(".").pop() ?? "");
        if (String(args.path).endsWith(".part1") && drops-- > 0)
          throw new SandboxUnresponsiveError("The computer did not answer fs_write");
      }
      return call(tool, args);
    };
    const content = new Uint8Array(400 * 1024);
    await provider.writeFile(computer, { path: "out/big.bin", content }, ctx);
    expect(sent.sort()).toEqual(["part0", "part1", "part1", "part2"]);

    // Dropped twice, the write stops and no further pieces are sent.
    drops = 2;
    sent.length = 0;
    await expect(
      provider.writeFile(
        computer,
        { path: "out/big.bin", content: new Uint8Array(4096 * 1024) },
        ctx,
      ),
    ).rejects.toThrow("did not answer");
    expect(sent.length).toBeLessThan(10);
  });

  it("stops a write when joining the pieces fails", async () => {
    const desktop = new FakeWuyingDesktop();
    const provider = desktop.provider();
    const computer = await provisionPrepared(provider, { botId: "bot", homePath: "/h" }, ctx);
    const scripts: string[] = [];
    desktop.exec = (args) => {
      const script = String((args.args as string[]).at(-1));
      scripts.push(script);
      return script.includes("IO.File]::Create")
        ? {
            status: "completed",
            exit_code: 1,
            stdout: "",
            // PowerShell follows the message with the script it came from.
            stderr:
              "The file did not arrive whole\r\nAt line:1 char:300\r\n+ $ErrorActionPreference",
          }
        : { status: "completed", exit_code: 0, stdout: "", stderr: "" };
    };
    const failed = await provider
      .writeFile(computer, { path: "out/big.bin", content: new Uint8Array(300 * 1024) }, ctx)
      .catch((error: Error) => error.message);
    expect(failed).toBe("The file did not arrive whole");
    // The pieces and the unfinished join are removed.
    expect(scripts.at(-1)).toMatch(/part' \+ \$i\) -Force .*\.joined' -Force/);
  });

  it("saves a workspace without dependency folders, and reports one too large to save", async () => {
    const desktop = new FakeWuyingDesktop();
    const provider = desktop.provider();
    const computer = await provisionPrepared(provider, { botId: "bot", homePath: "/h" }, ctx);
    const text = (value: string) => new TextEncoder().encode(value);
    await provider.writeFile(
      computer,
      { path: "src/run.sh", content: text("x"), executable: true },
      ctx,
    );
    await provider.writeFile(
      computer,
      { path: "node_modules/pkg/index.js", content: text("y") },
      ctx,
    );
    const saved = [];
    for await (const file of provider.exportWorkspace(computer, ctx)) saved.push(file);
    expect(saved).toEqual([{ path: "src/run.sh", content: text("x"), executable: true }]);
    await expect(
      (async () => {
        for await (const _ of provider.exportWorkspace(computer, ctx, {
          maxBytes: 0,
          maxFiles: 10,
        }));
      })(),
    ).rejects.toBeInstanceOf(WorkspaceTooLargeError);
  });

  it("reads past the default size limit only when the caller allows more", async () => {
    const desktop = new FakeWuyingDesktop();
    const provider = desktop.provider();
    const computer = await provisionPrepared(provider, { botId: "bot", homePath: "/h" }, ctx);
    const big = Uint8Array.from({ length: 16 * 1024 * 1024 + 7 }, (_, at) => (at * 7) % 253);
    // A large write is sent in pieces the real desktop joins; put the file in place directly.
    const answer = desktop.call.bind(desktop);
    let stored = "";
    vi.spyOn(desktop, "call").mockImplementation(async (tool, args) => {
      if (tool === "fs_write" && !stored) stored = String(args.path);
      return answer(tool, args);
    });
    await provider.writeFile(computer, { path: "video.mp4", content: new Uint8Array(1) }, ctx);
    await answer("fs_write", {
      path: stored,
      data: Buffer.from(big).toString("base64"),
      encoding: "base64",
      overwrite: true,
    });
    await expect(provider.readFile(computer, "video.mp4", ctx)).rejects.toBeInstanceOf(
      SandboxFileTooLargeError,
    );
    const read = await provider.readFile(computer, "video.mp4", ctx, {
      maxBytes: 20 * 1024 * 1024,
    });
    expect(read.byteLength).toBe(big.byteLength);
    expect(Buffer.from(read).equals(Buffer.from(big))).toBe(true);
    await expect(
      provider.readFile(computer, "video.mp4", ctx, { maxBytes: 16 * 1024 * 1024 }),
    ).rejects.toBeInstanceOf(SandboxFileTooLargeError);
  });

  it("cancels a queued download without waiting for the busy desktop or losing a lane", async () => {
    const desktop = new FakeWuyingDesktop();
    const provider = desktop.provider();
    const computer = await provisionPrepared(provider, { botId: "bot", homePath: "/h" }, ctx);
    const content = new Uint8Array([42]);
    await provider.writeFile(computer, { path: "sample", content }, ctx);
    const answer = desktop.call.bind(desktop);
    const busy = deferred<void>();
    const release = deferred<void>();
    let reads = 0;
    vi.spyOn(desktop, "call").mockImplementation(async (tool, args) => {
      if (tool === "fs_read") {
        if (++reads === 8) busy.resolve();
        await release.promise;
      }
      return answer(tool, args);
    });
    const download = (signal = ctx.signal) =>
      provider.readFile(computer, "sample", { ...ctx, signal });
    const active = Array.from({ length: 8 }, () => download());
    await busy.promise;
    const controller = new AbortController();
    const queued = download(controller.signal);
    try {
      await flush();
      controller.abort();
      await expect(queued).rejects.toMatchObject({ name: "AbortError" });
      expect(reads).toBe(8);
    } finally {
      release.resolve();
      await Promise.all(active);
    }
    expect(await download()).toEqual(content);
    expect(reads).toBe(9);
  });

  it("reads a large file and a whole workspace several pieces at once, in order", async () => {
    const desktop = new FakeWuyingDesktop();
    const provider = desktop.provider();
    const computer = await provisionPrepared(provider, { botId: "bot", homePath: "/h" }, ctx);
    // Five pieces of 32 KiB and a short last one, each byte telling where it belongs.
    const large = Uint8Array.from({ length: 5 * 32 * 1024 + 5 }, (_, at) => (at * 31) % 251);
    const names = ["a.bin", "b/c.txt", "b/d.txt", "e.bin", "f.txt", "g.txt", "h.txt", "i.txt"];
    for (const path of names) {
      const content = path.endsWith(".bin") ? large : new TextEncoder().encode(path);
      await provider.writeFile(computer, { path, content }, ctx);
    }
    const answer = desktop.call.bind(desktop);
    let reading = 0;
    let most = 0;
    let failing: string | undefined;
    let short = false;
    vi.spyOn(desktop, "call").mockImplementation(async (tool, args) => {
      if (tool !== "fs_read") return answer(tool, args);
      // A gateway may hand back less than it was asked for.
      if (short && args.offset === 64 * 1024) return answer(tool, { ...args, max_bytes: 100 });
      reading += 1;
      most = Math.max(most, reading);
      // Later pieces answer sooner, so order cannot come from arrival.
      const wait = 8 - Math.floor(Number(args.offset ?? 0) / (32 * 1024));
      await new Promise((resolve) => setTimeout(resolve, wait));
      reading -= 1;
      if (failing && String(args.path).endsWith(failing)) throw new Error("read refused");
      return answer(tool, args);
    });

    expect(await provider.readFile(computer, "a.bin", ctx)).toEqual(large);
    // Everything after the first piece, which tells the size, is asked for together.
    expect(most).toBe(5);
    // A piece that comes back short is followed from where it ended, leaving no gap.
    short = true;
    expect(await provider.readFile(computer, "a.bin", ctx)).toEqual(large);
    short = false;

    most = 0;
    const saved = [];
    for await (const file of provider.exportWorkspace(computer, ctx)) saved.push(file);
    expect(saved.map((file) => file.path)).toEqual(names);
    expect(saved[0]?.content).toEqual(large);
    expect(saved[3]?.content).toEqual(large);
    expect(new TextDecoder().decode(saved[2]?.content)).toBe("b/d.txt");
    // Eight files at once to begin with, then ten pieces of the two large ones wait for eight lanes.
    expect(most).toBe(8);

    failing = "f.txt";
    const paths: string[] = [];
    await expect(
      (async () => {
        for await (const file of provider.exportWorkspace(computer, ctx)) paths.push(file.path);
      })(),
    ).rejects.toThrow("read refused");
    // The files before the one that failed still arrive, in order.
    expect(paths).toEqual(["a.bin", "b/c.txt", "b/d.txt", "e.bin"]);
  });

  it("escapes every quote PowerShell reads as a single quote", () => {
    expect(psLiteral("C:\\it's \u2018a\u2019 \u201Ab\u201B")).toBe(
      "'C:\\it''s \u2018\u2018a\u2019\u2019 \u201A\u201Ab\u201B\u201B'",
    );
  });

  it("treats a desktop the control plane no longer lists as gone", async () => {
    const desktop = new FakeWuyingDesktop();
    vi.spyOn(desktop, "desktopStatus").mockResolvedValue(null);
    const error = await desktop
      .provider()
      .provision({ botId: "bot", homePath: "/h" }, ctx)
      .catch((caught: unknown) => caught);
    expect(isSandboxGoneError(error)).toBe(true);
  });

  it("runs commands in the home with UTF-8 PowerShell output", async () => {
    const desktop = new FakeWuyingDesktop();
    const provider = desktop.provider();
    const computer = await provisionPrepared(provider, { botId: "bot", homePath: "/h" }, ctx);
    desktop.exec = () => ({ status: "completed", exit_code: 3, stdout: "out", stderr: "err" });
    const events = await run(desktop, computer, [
      "powershell.exe",
      "-NoLogo",
      "-Command",
      "Get-Date",
    ]);
    expect(events).toEqual([
      { type: "stdout", data: "out" },
      { type: "stderr", data: "err" },
      { type: "exit", code: 3 },
    ]);
    const exec = desktop.calls.findLast((call) => call.tool === "process_exec");
    expect(exec?.args).toMatchObject({
      program: "powershell.exe",
      cwd: `${FAKE_PROFILE}\\rakazo\\bot`,
    });
    expect((exec?.args.args as string[] | undefined)?.at(-1)).toMatch(
      /^\[Console\]::OutputEncoding=.*Get-Date$/,
    );
  });

  it("reports a command that ran out of time", async () => {
    const desktop = new FakeWuyingDesktop();
    const computer = await provisionPrepared(
      desktop.provider(),
      { botId: "b", homePath: "/h" },
      ctx,
    );
    desktop.exec = () => ({
      status: "timeout",
      exit_code: null,
      outcome_unknown: true,
      stdout: "",
      stderr: "",
    });
    expect((await run(desktop, computer, ["ping.exe"])).at(-1)).toEqual({
      type: "exit",
      code: 124,
    });
  });

  it("runs a command allowed over a minute detached and streams its output", async () => {
    const desktop = new FakeWuyingDesktop();
    const provider = desktop.provider();
    const computer = await provisionPrepared(provider, { botId: "bot", homePath: "/h" }, ctx);
    desktop.background = { stdout: "第 1 行\r\n", stderr: "warn", code: 7, polls: 2 };
    const events: ProcessEvent[] = [];
    for await (const event of provider.execute(
      computer,
      { argv: ["powershell.exe", "-Command", "npm install"], timeoutMs: 600_000 },
      ctx,
    ))
      events.push(event);
    expect(events).toEqual([
      { type: "stdout", data: "第 1 行\r\n" },
      { type: "stderr", data: "warn" },
      { type: "exit", code: 7 },
    ]);
    expect(desktop.calls.some((call) => call.tool === "process_exec")).toBe(false);
    // The command reaches PowerShell encoded, untouched by command-line quoting.
    expect(desktop.backgroundCommand).toMatch(/^\[Console\]::OutputEncoding=.*npm install$/);
    const long = `Write-Output '${"x".repeat(20_000)}'`;
    for await (const _ of provider.execute(
      computer,
      { argv: ["powershell.exe", "-Command", long], timeoutMs: 600_000 },
      ctx,
    ));
    // One too long for a command line goes through a file instead.
    expect(desktop.backgroundCommand?.endsWith(long)).toBe(true);
    // So does a short script whose other arguments make the command line too long.
    desktop.calls.length = 0;
    for await (const _ of provider.execute(
      computer,
      {
        argv: ["powershell.exe", "-Command", "Write-Output $args", "y".repeat(31_000)],
        timeoutMs: 600_000,
      },
      ctx,
    ));
    expect(
      desktop.calls.some(
        (call) => call.tool === "fs_write" && String(call.args.path).endsWith("\\command.ps1"),
      ),
    ).toBe(true);
    const launch = desktop.calls.find((call) => call.tool === "app_start");
    const dir = /'([^']+)\\run\.ps1'/.exec(
      String((launch?.args.args as string[] | undefined)?.at(-1)),
    )?.[1];
    expect(dir?.startsWith(`${FAKE_PROFILE}\\rakazo\\.runs\\`)).toBe(true);
    expect(desktop.has(dir ?? "")).toBe(false);
  });

  it("stops a detached command when its run is cancelled", async () => {
    const desktop = new FakeWuyingDesktop();
    const provider = desktop.provider();
    const computer = await provisionPrepared(provider, { botId: "bot", homePath: "/h" }, ctx);
    desktop.background = { stdout: "started", code: null };
    const abort = new AbortController();
    const events: ProcessEvent[] = [];
    await expect(
      (async () => {
        for await (const event of provider.execute(
          computer,
          { argv: ["ping.exe", "-t", "127.0.0.1"], timeoutMs: 600_000 },
          { ...ctx, signal: abort.signal },
        )) {
          events.push(event);
          abort.abort(new Error("cancelled"));
        }
      })(),
    ).rejects.toThrow("cancelled");
    expect(events).toEqual([{ type: "stdout", data: "started" }]);
    expect(desktop.calls.some((call) => call.tool === "app_stop")).toBe(true);
    const cleanup = desktop.calls.find((call) => call.tool === "process_exec");
    expect(String(cleanup?.args.args)).toContain("taskkill.exe");
    expect(desktop.calls.at(-1)).toMatchObject({ tool: "fs_delete", args: { recursive: true } });
  });

  it("presses single keys natively and sends chords through SendKeys", async () => {
    const desktop = new FakeWuyingDesktop();
    const provider = desktop.provider();
    const computer = await provisionPrepared(provider, { botId: "bot", homePath: "/h" }, ctx);
    await provider.act(
      computer,
      {
        actions: [
          { kind: "key", key: "Return" },
          { kind: "key", key: "c", modifiers: ["ctrl"] },
          { kind: "key", key: "ctrl+shift+Left" },
        ],
        observe: false,
      },
      ctx,
    );
    expect(
      desktop.calls.filter((call) => call.tool === "input_keyboard").map((call) => call.args),
    ).toEqual([{ key: "Enter", action: "press" }]);
    expect(desktop.sentKeys).toEqual(["^c", "^+{LEFT}"]);
    expect(
      [...desktop.calls].reverse().find((call) => call.tool === "fs_delete")?.args.path,
    ).toMatch(/\\rakazo\\.runs\\/);
  });

  it("maps key names to the gateway's names and SendKeys codes", () => {
    expect(windowsKeyChord("BackSpace")).toEqual({ native: "Backspace" });
    expect(windowsKeyChord("Prior")).toEqual({ native: "PageUp" });
    expect(windowsKeyChord("a")).toEqual({ native: "a" });
    expect(windowsKeyChord("super")).toEqual({ native: "Meta" });
    expect(windowsKeyChord("A", ["ctrl"])).toEqual({ sendKeys: "^a" });
    expect(windowsKeyChord("+", ["ctrl"])).toEqual({ sendKeys: "^{+}" });
    expect(windowsKeyChord("F5")).toEqual({ sendKeys: "{F5}" });
    expect(windowsKeyChord("Tab", ["alt"])).toEqual({ sendKeys: "%{TAB}" });
    expect(() => windowsKeyChord("r", ["super"])).toThrow("not available");
    expect(() => windowsKeyChord("c", ["hyper"])).toThrow("Unknown modifier");
  });

  it("quotes arguments the way Windows reads them back", () => {
    expect(quoteWindowsArgument("plain")).toBe("plain");
    expect(quoteWindowsArgument("")).toBe('""');
    expect(quoteWindowsArgument("a b")).toBe('"a b"');
    expect(quoteWindowsArgument('c"d')).toBe('"c\\"d"');
    expect(quoteWindowsArgument("C:\\dir with space\\")).toBe('"C:\\dir with space\\\\"');
  });

  it("maps actions from the scaled screenshot back to desktop pixels", async () => {
    const desktop = new FakeWuyingDesktop();
    const provider = desktop.provider();
    const computer = await provisionPrepared(provider, { botId: "bot", homePath: "/h" }, ctx);
    const observed = await provider.observe(computer, ctx);
    expect(observed).toMatchObject({ width: 1600, height: 1000, cursor: { x: 400, y: 200 } });
    await provider.act(
      computer,
      {
        actions: [
          { kind: "pointer", type: "click", x: 100, y: 50 },
          { kind: "pointer", type: "down", x: 10, y: 10 },
          { kind: "pointer", type: "up", x: 20, y: 30 },
          { kind: "key", key: "c", modifiers: ["ctrl"] },
          { kind: "scroll", direction: "down", amount: 2 },
        ],
        observe: false,
      },
      ctx,
    );
    const input = desktop.calls.filter((call) => call.tool.startsWith("input_"));
    expect(input.map((call) => call.args)).toEqual([
      { action: "click", button: "left", x: 200, y: 100 },
      { action: "move", x: 20, y: 20 },
      { action: "drag", button: "left", x: 20, y: 20, to_x: 40, to_y: 60 },
      { action: "scroll", scroll: -2 },
    ]);
  });

  it("hands the screen to the app as a one-time Wuying login", async () => {
    const desktop = new FakeWuyingDesktop();
    const provider = desktop.provider();
    const computer = await provisionPrepared(provider, { botId: "bot", homePath: "/h" }, ctx);
    const screen = await provider.connectScreen(computer, { view: "stream" }, ctx);
    const url = new URL(screen.url ?? "");
    expect(url.protocol).toBe("wuying:");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      desktop_id: "ecd-fake",
      region_id: "cn-hangzhou",
      auth_code: "one-time-code",
    });
    // The app learns the code works once from this, never from the URL.
    expect(screen.singleUseSignIn).toEqual({ screen: "ecd-fake:cn-hangzhou" });
  });

  it("removes only the computer's home, never the desktop", async () => {
    const desktop = new FakeWuyingDesktop();
    const provider = desktop.provider();
    const a = await provisionPrepared(provider, { botId: "a", homePath: "/h" }, ctx);
    await provisionPrepared(provider, { botId: "b", homePath: "/h" }, ctx);
    await provider.destroy(a, ctx);
    expect(desktop.has(`${FAKE_PROFILE}\\rakazo\\a`)).toBe(false);
    expect(desktop.has(`${FAKE_PROFILE}\\rakazo\\b`)).toBe(true);
    expect(desktop.control).not.toContain("stop");
  });

  it("checks credentials and accepts confirmed absence during strict deletion", async () => {
    const desktop = new FakeWuyingDesktop();
    const provider = desktop.provider();
    const computer = await provisionPrepared(provider, { botId: "bot", homePath: "/h" }, ctx);
    const refused = new Error("Access denied");
    const status = vi
      .spyOn(desktop, "desktopStatus")
      .mockRejectedValueOnce(sandboxNotFoundError("Wuying desktop not found"))
      .mockRejectedValueOnce(refused)
      .mockRejectedValueOnce(sandboxNotFoundError("Wuying desktop not found"))
      .mockRejectedValueOnce(refused);

    await expect(provider.assertDestroyConnection(computer, ctx.signal)).resolves.toBeUndefined();
    await expect(provider.assertDestroyConnection(computer, ctx.signal)).rejects.toBe(refused);
    await expect(
      provider.destroy(computer, ctx, { requireRemoval: true }),
    ).resolves.toBeUndefined();
    await expect(provider.destroy(computer, ctx, { requireRemoval: true })).rejects.toBe(refused);
    expect(status).toHaveBeenCalledTimes(4);
    expect(desktop.calls.some(({ tool }) => tool === "fs_delete")).toBe(false);
  });

  it("waits for the user to start a stopped desktop before removing its workspace", async () => {
    const desktop = new FakeWuyingDesktop();
    const provider = desktop.provider();
    const computer = await provisionPrepared(provider, { botId: "bot", homePath: "/h" }, ctx);
    const home = `${FAKE_PROFILE}\\rakazo\\bot`;
    desktop.status = "Stopped";

    await expect(provider.assertDestroyConnection(computer, ctx.signal)).rejects.toMatchObject({
      kind: "CONFLICT",
    });
    await expect(provider.destroy(computer, ctx, { requireRemoval: true })).rejects.toThrow(
      "Start the Wuying desktop and try again",
    );
    await expect(provider.destroy(computer, ctx)).resolves.toBeUndefined();
    expect(desktop.has(home)).toBe(true);
    expect(desktop.control).not.toContain("start");

    desktop.status = "Running";
    await provider.destroy(computer, ctx, { requireRemoval: true });
    expect(desktop.has(home)).toBe(false);
  });

  it("removes only well-formed workspace children", async () => {
    const desktop = new FakeWuyingDesktop();
    const provider = desktop.provider();
    const computer = await provisionPrepared(provider, { botId: "bot", homePath: "/h" }, ctx);
    await provider.workspaceDirectories(computer, { action: "ensure", paths: ["bots/x"] }, ctx);
    expect(await provider.workspaceDirectories(computer, { action: "list" }, ctx)).toEqual([
      "bots/x",
    ]);
    await expect(
      provider.workspaceDirectories(
        computer,
        { action: "remove", parent: "bots", names: ["..\\other"] },
        ctx,
      ),
    ).rejects.toThrow("escapes");
    await provider.workspaceDirectories(
      computer,
      { action: "remove", parent: "bots", names: ["x"] },
      ctx,
    );
    expect(await provider.workspaceDirectories(computer, { action: "list" }, ctx)).toEqual([]);
  });
});
