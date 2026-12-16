import { createHash } from "node:crypto";
import type { ProcessEvent } from "@rakazo/adapter-kit";
import { SandboxUnresponsiveError } from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
import { describe, expect, it, vi } from "vitest";
import {
  assertSandboxWorkspaceContract,
  provisionPrepared,
} from "../../../computers/sandbox/sandbox-test-support.js";
import { detectWuyingPlatform } from "./wuying-mcp.js";
import { FAKE_HOME, FAKE_PROFILE, FakeWuyingDesktop } from "./wuying-sandbox.test-support.js";

const ctx = {
  operationId: "1",
  traceId: "1",
  spaceId: "w",
  userId: "u",
  signal: new AbortController().signal,
};

describe("WuyingSandboxProvider on a Linux desktop", () => {
  const linux = async (botId = "bot") => {
    const desktop = new FakeWuyingDesktop("linux");
    const provider = desktop.provider();
    const computer = await provisionPrepared(provider, { botId, homePath: "/h" }, ctx);
    return { desktop, provider, computer };
  };
  const scripts = (desktop: FakeWuyingDesktop) =>
    desktop.calls
      .filter((call) => call.tool === "process_exec" && call.args.program === "/bin/sh")
      .map((call) => String((call.args.args as string[]).at(-1)));

  it("meets the shared workspace contract", async () => {
    const { provider, computer } = await linux("portable");
    await assertSandboxWorkspaceContract(provider, computer, ctx);
  });

  it("tells a Linux desktop from a Windows one by the home folder its gateway reports", async () => {
    expect(await detectWuyingPlatform(new FakeWuyingDesktop(), ctx.signal)).toMatchObject({
      os: "win32",
      profile: FAKE_PROFILE,
      shell: "powershell.exe",
    });
    const desktop = new FakeWuyingDesktop("linux");
    expect(await detectWuyingPlatform(desktop, ctx.signal)).toMatchObject({
      os: "linux",
      profile: FAKE_HOME,
      shell: "/bin/bash",
    });
    // One that reports neither home folder is not a desktop a computer can use.
    const homeless = new FakeWuyingDesktop("linux");
    homeless.call = async (_tool, args) => ({ data: { name: args.name, value: "" }, images: [] });
    await expect(detectWuyingPlatform(homeless, ctx.signal)).rejects.toThrow("no home folder");
    // And one that cannot be reached says so, rather than passing for the other OS.
    const down = new FakeWuyingDesktop("linux");
    down.gatewayDownCalls = 1;
    await expect(detectWuyingPlatform(down, ctx.signal)).rejects.toBeInstanceOf(
      SandboxUnresponsiveError,
    );
  });

  it("lets a caller with seconds to spare give up alone while a start waits on the same look", async () => {
    const desktop = new FakeWuyingDesktop("linux");
    const provider = desktop.provider();
    // The desktop takes its time to say what it runs.
    const asked = deferred<void>();
    const real = desktop.call.bind(desktop);
    vi.spyOn(desktop, "call").mockImplementation(async (tool, args) => {
      if (tool === "env_get") await asked.promise;
      return real(tool, args);
    });
    const hurried = new AbortController();
    const quick = provider.prepare(
      { id: "x", botId: "bot-a", kind: "wuying", providerRef: "x" },
      { ...ctx, signal: hurried.signal },
    );
    const start = provider.provision({ botId: "bot-b", homePath: "/h" }, ctx);
    hurried.abort(new Error("out of time"));
    await expect(quick).rejects.toThrow("out of time");
    // The look both waited on goes on, and the start gets its answer.
    asked.resolve();
    await expect(start).resolves.toMatchObject({ botId: "bot-b", kind: "wuying" });
  });

  it("makes a second computer's folders without looking at the desktop first", async () => {
    const { desktop, provider } = await linux("bot-a");
    desktop.calls.length = 0;
    const second = await provisionPrepared(provider, { botId: "bot-b", homePath: "/h" }, ctx);
    await provider.workspaceDirectories(
      second,
      { action: "ensure", paths: ["bots", "bots/one", ".browser-profiles"] },
      ctx,
    );
    // Each call is seconds through the gateway: one look for a home to restore, then one call
    // per folder that is missing and none for the folders above them, which are there.
    expect(desktop.calls.map((call) => call.tool).sort()).toEqual([
      "fs_info",
      "fs_mkdir",
      "fs_mkdir",
      "fs_mkdir",
      "fs_mkdir",
    ]);
    expect(desktop.has(`${FAKE_HOME}/rakazo/bot-b/bots/one`)).toBe(true);
  });

  it("keeps each computer's home in its own folder under the user's home", async () => {
    const { desktop, provider, computer } = await linux("bot-a");
    expect(desktop.has(`${FAKE_HOME}/rakazo/bot-a`)).toBe(true);
    expect(await provider.environment(computer, ctx)).toEqual({
      platform: "linux",
      home: `${FAKE_HOME}/rakazo/bot-a`,
      shell: "/bin/bash",
    });
    // Names Windows reserves are ordinary files here, and case tells two files apart.
    const text = (value: string) => new TextEncoder().encode(value);
    await provider.writeFile(computer, { path: "notes/aux.txt", content: text("a") }, ctx);
    await provider.writeFile(computer, { path: "notes/AUX.txt", content: text("b") }, ctx);
    expect((await provider.listFiles(computer, "notes", ctx)).map((file) => file.path)).toEqual([
      "notes/aux.txt",
      "notes/AUX.txt",
    ]);
    await expect(provider.listFiles(computer, "../bot-b", ctx)).rejects.toThrow("escapes");
    await provisionPrepared(provider, { botId: "bot-b", homePath: "/h" }, ctx);
    await provider.destroy(computer, ctx);
    expect(desktop.has(`${FAKE_HOME}/rakazo/bot-a`)).toBe(false);
    expect(desktop.has(`${FAKE_HOME}/rakazo/bot-b`)).toBe(true);
  });

  it("lets two writes make the same new folder at once", async () => {
    for (const os of ["linux", "win32"] as const) {
      const desktop = new FakeWuyingDesktop(os);
      const provider = desktop.provider();
      const computer = await provisionPrepared(provider, { botId: "bot", homePath: "/h" }, ctx);
      desktop.calls.length = 0;
      const text = (value: string) => new TextEncoder().encode(value);
      // Both find the folder missing; the gateway refuses the second one's fs_mkdir.
      await Promise.all([
        provider.writeFile(computer, { path: "shared/a.txt", content: text("a") }, ctx),
        provider.writeFile(computer, { path: "shared/b.txt", content: text("b") }, ctx),
      ]);
      expect(desktop.calls.filter((call) => call.tool === "fs_mkdir")).toHaveLength(2);
      expect((await provider.listFiles(computer, "shared", ctx)).map((file) => file.path)).toEqual([
        "shared/a.txt",
        "shared/b.txt",
      ]);
    }
  });

  it("runs commands as given, removing unset variables in the command itself", async () => {
    const { desktop, provider, computer } = await linux();
    desktop.exec = () => ({ status: "completed", exit_code: 3, stdout: "out", stderr: "err" });
    const events: ProcessEvent[] = [];
    for await (const event of provider.execute(
      computer,
      {
        argv: ["/bin/bash", "-lc", "echo 中文"],
        cwd: "work",
        env: { A: "1" },
        unsetEnv: ["TOKEN"],
        timeoutMs: 30_000,
      },
      ctx,
    ))
      events.push(event);
    expect(events).toEqual([
      { type: "stdout", data: "out" },
      { type: "stderr", data: "err" },
      { type: "exit", code: 3 },
    ]);
    expect(desktop.calls.findLast((call) => call.tool === "process_exec")?.args).toMatchObject({
      program: "env",
      args: ["-u", "TOKEN", "--", "/bin/bash", "-lc", "echo 中文"],
      cwd: `${FAKE_HOME}/rakazo/bot/work`,
      env: { A: "1" },
    });
  });

  it("runs a command allowed over a minute detached and streams its output", async () => {
    const { desktop, provider, computer } = await linux();
    desktop.background = { stdout: "第 1 行\n", stderr: "warn", code: 7, polls: 2 };
    const events: ProcessEvent[] = [];
    for await (const event of provider.execute(
      computer,
      { argv: ["/bin/bash", "-lc", "npm install && echo 'it''s done'"], timeoutMs: 600_000 },
      ctx,
    ))
      events.push(event);
    expect(events).toEqual([
      { type: "stdout", data: "第 1 行\n" },
      { type: "stderr", data: "warn" },
      { type: "exit", code: 7 },
    ]);
    expect(desktop.calls.some((call) => call.tool === "process_exec")).toBe(false);
    // The command reaches the shell whole, quotes included.
    expect(desktop.backgroundCommand).toBe("npm install && echo 'it''s done'");
    const launch = desktop.calls.find((call) => call.tool === "app_start");
    expect(launch?.args).toMatchObject({ program: "/bin/sh", cwd: `${FAKE_HOME}/rakazo/bot` });
    const script = String((launch?.args.args as string[] | undefined)?.[0]);
    expect(script).toMatch(new RegExp(`^${FAKE_HOME}/rakazo/\\.runs/[0-9a-f-]{36}/run\\.sh$`));
    expect(desktop.has(script.slice(0, script.lastIndexOf("/")))).toBe(false);
  });

  it("spends five rounds of gateway calls on a quick detached command", async () => {
    const { desktop, provider, computer } = await linux();
    const quick = async () => {
      desktop.calls.length = 0;
      for await (const _ of provider.execute(
        computer,
        { argv: ["/bin/bash", "-lc", "true"], timeoutMs: 600_000 },
        ctx,
      ));
      return desktop.calls.map((call) => call.tool);
    };
    // The desktop's first one also makes the folder that holds every run's own.
    const first = await quick();
    expect(first.filter((tool) => tool === "fs_mkdir").length).toBeGreaterThan(2);
    // Each call is seconds through the gateway. Together: the two folders, neither looked at
    // first; the launch script; the start; the exit code with both outputs; what was printed
    // up to the end.
    expect(await quick()).toEqual([
      "fs_mkdir",
      "fs_mkdir",
      "fs_write",
      "app_start",
      "fs_read",
      "fs_read",
      "fs_read",
      "fs_read",
      "fs_read",
      "fs_delete",
    ]);
  });

  it("ends a detached command's whole session when its run is cancelled", async () => {
    const { desktop, provider, computer } = await linux();
    desktop.background = { stdout: "started", code: null };
    const abort = new AbortController();
    const events: ProcessEvent[] = [];
    await expect(
      (async () => {
        for await (const event of provider.execute(
          computer,
          { argv: ["sleep", "600"], timeoutMs: 600_000 },
          { ...ctx, signal: abort.signal },
        )) {
          events.push(event);
          abort.abort(new Error("cancelled"));
        }
      })(),
    ).rejects.toThrow("cancelled");
    expect(events).toEqual([{ type: "stdout", data: "started" }]);
    // Stopping the launcher alone would leave the command itself running.
    const after = desktop.calls.slice(desktop.calls.findIndex((call) => call.tool === "app_stop"));
    expect(after.map((call) => call.tool)).toEqual(["app_stop", "process_exec", "fs_delete"]);
    const stop = scripts(desktop).at(-1);
    expect(stop).toContain(`pid=$(cat '${FAKE_HOME}/rakazo/.runs/`);
    expect(stop).toContain('kill -s KILL -- "-$pid"');
  });

  it("writes a large file in pieces, joins them with the shell and marks it executable", async () => {
    const { desktop, provider, computer } = await linux();
    desktop.calls.length = 0;
    // 600 KiB: four pieces of at most 192 KiB, each its own gateway call.
    const content = new Uint8Array(600 * 1024).fill(7);
    await provider.writeFile(computer, { path: "out/big.bin", content, executable: true }, ctx);
    const writes = desktop.calls
      .filter((call) => call.tool === "fs_write" && String(call.args.path).includes(".part"))
      .map((call) => ({
        name: String(call.args.path).split("/").pop() ?? "",
        size: Buffer.from(String(call.args.data), "base64").byteLength,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const stem = /^big\.bin\.[0-9a-f]{8}/.exec(writes[0]?.name ?? "")?.[0];
    expect(writes).toEqual([
      { name: `${stem}.part0`, size: 192 * 1024 },
      { name: `${stem}.part1`, size: 192 * 1024 },
      { name: `${stem}.part2`, size: 192 * 1024 },
      { name: `${stem}.part3`, size: 24 * 1024 },
    ]);
    const target = `${FAKE_HOME}/rakazo/bot/out/big.bin`;
    const [join, remove, mark] = scripts(desktop);
    // Joined in order beside the target, checked whole, then moved over it.
    expect(join).toContain(`s='${target}.${stem?.slice(-8)}'`);
    expect(join).toContain('[ "$i" -lt 4 ]');
    expect(join).toContain(`= ${createHash("sha256").update(content).digest("hex")} ]`);
    expect(join?.endsWith(`mv -f -- "$s.joined" '${target}'`)).toBe(true);
    expect(remove).toContain('rm -f -- "$s.part$i"');
    // Files carry the bit here, so a bot can run what was written.
    expect(mark).toBe(`chmod +x -- '${target}'`);
    expect(desktop.read(`${FAKE_HOME}/rakazo/bot/.rakazo-executables.json`)?.toString()).toBe(
      '["out/big.bin"]',
    );
  });

  it("stops a write when joining the pieces fails", async () => {
    const { desktop, provider, computer } = await linux();
    const ran: string[] = [];
    desktop.exec = (args) => {
      const script = String((args.args as string[]).at(-1));
      ran.push(script);
      return script.startsWith("set -e")
        ? {
            status: "completed",
            exit_code: 1,
            stdout: "",
            stderr: "The file did not arrive whole\n",
          }
        : { status: "completed", exit_code: 0, stdout: "", stderr: "" };
    };
    await expect(
      provider.writeFile(
        computer,
        { path: "out/big.bin", content: new Uint8Array(300 * 1024) },
        ctx,
      ),
    ).rejects.toThrow("The file did not arrive whole");
    // The pieces and the unfinished join are removed.
    expect(ran.at(-1)).toMatch(/rm -f -- "\$s\.joined"$/);
  });

  it("presses single keys natively and sends chords through xdotool", async () => {
    const { desktop, provider, computer } = await linux();
    await provider.act(
      computer,
      {
        actions: [
          { kind: "key", key: "Return" },
          { kind: "key", key: "c", modifiers: ["ctrl"] },
          { kind: "key", key: "ctrl+shift+Left" },
          { kind: "key", key: "r", modifiers: ["super"] },
        ],
        observe: false,
      },
      ctx,
    );
    expect(
      desktop.calls.filter((call) => call.tool === "input_keyboard").map((call) => call.args),
    ).toEqual([{ key: "Enter", action: "press" }]);
    expect(desktop.sentKeys).toEqual(["ctrl+c", "ctrl+shift+Left", "super+r"]);
    expect(desktop.calls.findLast((call) => call.tool === "fs_delete")?.args.path).toMatch(
      /\/rakazo\/\.runs\//,
    );
  });

  it("types ASCII text and refuses anything else before typing any of it", async () => {
    const { desktop, provider, computer } = await linux();
    const type = (text: string) =>
      provider.act(computer, { actions: [{ kind: "clipboard", text }], observe: false }, ctx);
    await type("ls -la ~/Documents");
    await expect(type("打开 report.docx")).rejects.toThrow("ASCII characters only");
    expect(
      desktop.calls.filter((call) => call.tool === "input_text").map((call) => call.args.text),
    ).toEqual(["ls -la ~/Documents"]);
  });

  it("opens a workspace path with the desktop's own opener", async () => {
    const { desktop, provider, computer } = await linux();
    await provider.act(
      computer,
      { actions: [{ kind: "open", path: "report.pdf" }], observe: false },
      ctx,
    );
    expect(desktop.calls.findLast((call) => call.tool === "app_start")?.args).toEqual({
      program: "xdg-open",
      args: [`${FAKE_HOME}/rakazo/bot/report.pdf`],
    });
  });
});
