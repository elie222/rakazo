import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { SandboxUnresponsiveError } from "@rakazo/adapter-kit";
import type { WuyingDesktopTools, WuyingToolResult } from "./wuying-mcp.js";
import { WuyingToolError, wuyingToolResult } from "./wuying-mcp.js";
import type { WuyingControlPlane, WuyingDesktopStatus } from "./wuying-openapi.js";
import { WuyingSandboxProvider } from "./wuying-sandbox.js";

export const FAKE_PROFILE = "C:\\Users\\rakazo";
export const FAKE_HOME = "/home/rakazo";
// A tiny real JPEG header is enough: the provider only forwards the bytes.
const SCREEN = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString("base64");

type Entry = { path: string } & ({ kind: "directory" } | { kind: "file"; content: Buffer });

/**
 * An in-memory desktop, Windows unless asked for Linux, behind the gateway's system tools and the
 * ECD control plane.
 */
export class FakeWuyingDesktop implements WuyingDesktopTools, WuyingControlPlane {
  status: WuyingDesktopStatus = "Running";
  /** Whether a viewer is connected to the screen. */
  readonly calls: { tool: string; args: Record<string, unknown> }[] = [];
  readonly control: string[] = [];
  /** Scripted result for the next process_exec, or the default `echo` behaviour. */
  exec?: (args: Record<string, unknown>) => Record<string, unknown>;
  /**
   * What a background command prints and returns. It writes its output when started and its exit
   * code once the provider has looked for the exit file `polls` times; null never exits.
   */
  background?: { stdout: string; stderr?: string; code: number | null; polls?: number };
  /** Answers file reads without the file's size, which the gateway may leave out. */
  omitReadSize = false;
  /** Chords the desktop's key sender received, in order: SendKeys strings or xdotool keys. */
  readonly sentKeys: string[] = [];
  /** How many more calls find the gateway not yet listening, as while the desktop starts. */
  gatewayDownCalls = 0;
  /** How many more calls the gateway refuses, as while a desktop's MCP service comes up. */
  gatewayRefusedCalls = 0;
  /** The shell command text of the last background run. */
  backgroundCommand?: string;
  private running?: { exit: string; code: number | null; polls: number };
  private readonly files = new Map<string, Entry>();
  private readonly sep: "\\" | "/";

  /** A background command ends once its exit file has been looked for often enough. */
  private lookForExit(path: string) {
    const running = this.running;
    if (!running || this.key(path) !== this.key(running.exit)) return;
    running.polls -= 1;
    if (running.polls <= 0 && running.code !== null) {
      this.write(running.exit, String(running.code));
      this.running = undefined;
    }
  }

  constructor(readonly os: "win32" | "linux" = "win32") {
    this.sep = os === "win32" ? "\\" : "/";
    for (const dir of os === "win32" ? ["C:", "C:\\Users", FAKE_PROFILE] : ["/home", FAKE_HOME])
      this.files.set(this.key(dir), { path: dir, kind: "directory" });
  }

  /** Windows reads a path the same whatever its case; Linux does not. */
  private key(path: string) {
    return this.os === "win32" ? path.replace(/\\+$/, "").toLowerCase() : path.replace(/\/+$/, "");
  }

  private parent(path: string) {
    return path.slice(0, path.lastIndexOf(this.sep));
  }

  provider(desktopId = "ecd-fake", referenceInUse?: () => Promise<boolean>) {
    return new WuyingSandboxProvider(
      { desktopId, endUserId: "end-user", regionId: "cn-hangzhou", referenceInUse },
      this,
      this,
    );
  }

  private write(path: string, text: string) {
    this.files.set(this.key(path), { path, kind: "file", content: Buffer.from(text, "utf8") });
  }

  has(path: string) {
    return this.files.has(this.key(path));
  }

  read(path: string) {
    const entry = this.files.get(this.key(path));
    return entry?.kind === "file" ? entry.content : undefined;
  }

  async desktopStatus(): Promise<WuyingDesktopStatus | null> {
    return this.status;
  }

  async startDesktop() {
    this.control.push("start");
    this.status = "Running";
  }

  async stopDesktop() {
    this.control.push("stop");
    this.status = "Stopped";
  }

  async authCode() {
    this.control.push("authCode");
    return "one-time-code";
  }

  async gatewayToken() {
    this.control.push("gatewayToken");
    return { token: "fake-gateway-token", renewAt: Number.MAX_SAFE_INTEGER };
  }

  async call(tool: string, args: Record<string, unknown>): Promise<WuyingToolResult> {
    this.calls.push({ tool, args });
    if (this.gatewayDownCalls > 0) {
      this.gatewayDownCalls -= 1;
      throw new SandboxUnresponsiveError("The computer gateway could not be reached");
    }
    if (this.gatewayRefusedCalls > 0) {
      this.gatewayRefusedCalls -= 1;
      return wuyingToolResult(tool, {
        isError: true,
        content: [{ type: "text", text: "The target cloud desktop is offline" }],
      });
    }
    // Read the way the real gateway's answers are, so an error means the same in both.
    return wuyingToolResult(tool, this.answer(tool, args));
  }

  /** What the gateway sends back: the tool's data, or an error when the tool refuses. */
  private answer(tool: string, args: Record<string, unknown>): CallToolResult {
    try {
      const { data, images } = this.run(tool, args);
      // A command that exited non-zero or ran out of time is marked an error, with its result.
      const failed =
        tool === "process_exec" && (data as { exit_code?: unknown } | undefined)?.exit_code !== 0;
      return {
        isError: failed,
        content: images.map((image) => ({ type: "image" as const, ...image })),
        structuredContent: { data: failed ? { ...(data as object), is_error: true } : data, tool },
      };
    } catch (error) {
      if (!(error instanceof WuyingToolError)) throw error;
      return {
        isError: true,
        content: [{ type: "text", text: error.message }],
        structuredContent: { error: { code: error.code, message: error.message }, tool },
      };
    }
  }

  private run(tool: string, args: Record<string, unknown>): WuyingToolResult {
    if (this.status !== "Running") throw new WuyingToolError(tool, "unavailable", "desktop is off");
    const result = (data: unknown, images: WuyingToolResult["images"] = []) => ({ data, images });
    const path = typeof args.path === "string" ? args.path : "";
    switch (tool) {
      case "env_get": {
        const variables: Record<string, string> =
          this.os === "win32"
            ? { USERPROFILE: FAKE_PROFILE }
            : { HOME: FAKE_HOME, SHELL: "/bin/bash" };
        // A variable that is not set has no value.
        return result({ name: args.name, value: variables[String(args.name)] ?? null });
      }
      case "fs_info": {
        this.lookForExit(path);
        const entry = this.files.get(this.key(path));
        if (!entry) throw new WuyingToolError(tool, "not_found", "entity not found");
        return result({ kind: entry.kind, path });
      }
      case "fs_mkdir":
        if (!this.files.has(this.key(this.parent(path))))
          throw new WuyingToolError(tool, "not_found", "parent missing");
        // The gateway refuses a folder that is already there.
        if (this.files.has(this.key(path)))
          throw new WuyingToolError(tool, "conflict", "entity already exists");
        this.files.set(this.key(path), { path, kind: "directory" });
        return result({ path });
      case "fs_write": {
        if (!this.files.has(this.key(this.parent(path))))
          throw new WuyingToolError(tool, "not_found", "parent missing");
        if (this.files.has(this.key(path)) && args.overwrite !== true)
          throw new WuyingToolError(tool, "already_exists", "exists");
        const content =
          args.encoding === "base64"
            ? Buffer.from(String(args.data), "base64")
            : Buffer.from(String(args.data), "utf8");
        this.files.set(this.key(path), { path, kind: "file", content });
        return result({ path, bytes_written: content.length });
      }
      case "fs_read": {
        this.lookForExit(path);
        const entry = this.files.get(this.key(path));
        if (entry?.kind !== "file")
          throw new WuyingToolError(tool, "not_found", "entity not found");
        const offset = Number(args.offset ?? 0);
        const max = Number(args.max_bytes ?? 1024);
        const slice = entry.content.subarray(offset, offset + max);
        return result({
          data: slice.toString(args.encoding === "base64" ? "base64" : "utf8"),
          bytes_read: slice.length,
          ...(this.omitReadSize ? {} : { size: entry.content.length }),
          truncated: offset + slice.length < entry.content.length,
        });
      }
      case "fs_list": {
        if (this.files.get(this.key(path))?.kind !== "directory")
          throw new WuyingToolError(tool, "not_found", "entity not found");
        const prefix = `${this.key(path)}${this.sep}`;
        const entries = [...this.files]
          .filter(
            ([name]) => name.startsWith(prefix) && !name.slice(prefix.length).includes(this.sep),
          )
          .map(([, entry]) => ({
            kind: entry.kind,
            // The Windows gateway answers with extended-length paths.
            path: this.os === "win32" ? `\\\\?\\${entry.path}` : entry.path,
            size: entry.kind === "file" ? entry.content.length : 4096,
          }));
        return result({ entries, truncated: false });
      }
      case "fs_delete":
        for (const name of [...this.files.keys()]) {
          if (
            name === this.key(path) ||
            (args.recursive && name.startsWith(`${this.key(path)}${this.sep}`))
          )
            this.files.delete(name);
        }
        return result({ path });
      case "process_exec": {
        if (this.exec) return result(this.exec(args));
        const argv = [String(args.program), ...((args.args as string[]) ?? [])];
        const echo = argv[0] === "echo" ? argv.slice(1).join(" ") : argv.at(-1);
        return result({
          status: "completed",
          exit_code: 0,
          stdout: `${echo}${this.os === "win32" ? "\r\n" : "\n"}`,
          stderr: "",
        });
      }
      case "app_start": {
        if (this.os === "linux") return result(this.startLinuxApp(args));
        if (args.program === "wscript.exe") {
          const vbs = this.read(String((args.args as string[]).at(-1)))?.toString("utf8") ?? "";
          const keys = /SendKeys "((?:[^"]|"")*)"/.exec(vbs)?.[1]?.replace(/""/g, '"');
          const done = /CreateTextFile\("([^"]+)"\)/.exec(vbs)?.[1];
          if (keys === undefined || !done) throw new WuyingToolError(tool, "invalid", "bad script");
          this.sentKeys.push(keys);
          this.write(done, "");
          return result({ app_id: "keys", status: "launched", stdio: "null" });
        }
        // The launcher runs run.ps1, which names the files the command's output goes to.
        const script = /'([^']+run\.ps1)'/.exec(String((args.args as string[]).at(-1)))?.[1];
        const run = script ? this.read(script)?.toString("utf8") : undefined;
        const out = run && /-RedirectStandardOutput '([^']+)'/.exec(run)?.[1];
        const err = run && /-RedirectStandardError '([^']+)'/.exec(run)?.[1];
        const exit = run && /-Destination '([^']+)'/.exec(run)?.[1];
        if (!out || !err || !exit)
          throw new WuyingToolError(tool, "invalid", "unexpected launcher");
        const encoded = /-EncodedCommand ([A-Za-z0-9+/=]+)/.exec(run)?.[1];
        this.backgroundCommand = encoded
          ? Buffer.from(encoded, "base64").toString("utf16le")
          : this.read(`${this.parent(script ?? "")}\\command.ps1`)?.toString("utf8");
        // Unscripted, a background command echoes its arguments like process_exec does.
        const echoed = /-ArgumentList '((?:[^']|'')*)'/.exec(run)?.[1]?.replace(/''/g, "'");
        const background = this.background ?? {
          stdout: `${this.backgroundCommand ?? echoed ?? ""}\r\n`,
          code: 0,
        };
        this.write(out, background.stdout);
        this.write(err, background.stderr ?? "");
        this.running = { exit, code: background.code, polls: background.polls ?? 1 };
        return result({ app_id: "app-1", status: "launched", stdio: "null" });
      }
      case "app_stop":
        this.running = undefined;
        return result({ app_id: args.app_id, stopped: true });
      case "screen_capture":
        return result(
          {
            image: { width: 1600, height: 1000, mime_type: "image/jpeg" },
            scaled: true,
            source: { width: 3200, height: 2000, x: 0, y: 0 },
          },
          [{ data: SCREEN, mimeType: "image/jpeg" }],
        );
      case "cursor_position":
        return result({ x: 800, y: 400 });
      case "window_active":
        // A Linux desktop names the window without its title.
        return result(
          this.os === "win32" ? { window_id: "0x1", title: "Explorer" } : { window_id: "0x1" },
        );
      case "window_list":
        return result({ windows: [{ window_id: "0x2", title: "xterm", visible: true }] });
      default:
        return result({});
    }
  }

  /** What was started: an app on the screen, a chord, or a detached command's script. */
  private startLinuxApp(args: Record<string, unknown>) {
    const argv = (args.args as string[] | undefined) ?? [];
    const invalid = () => new WuyingToolError("app_start", "invalid", "unexpected launcher");
    // Anything else is an app opened on the screen.
    if (args.program !== "/bin/sh") return { app_id: "opened", status: "launched", stdio: "null" };
    if (argv[0] === "-c") {
      const sent = /^xdotool key '([^']+)' && : > '([^']+)'$/.exec(argv[1] ?? "");
      if (!sent?.[1] || !sent[2]) throw invalid();
      this.sentKeys.push(sent[1]);
      this.write(sent[2], "");
      return { app_id: "keys", status: "launched", stdio: "null" };
    }
    const run = this.read(argv[0] ?? "")?.toString("utf8") ?? "";
    const started = /^setsid (.+) > '([^']+)' 2> '([^']+)' < \/dev\/null &$/m.exec(run);
    const exit = /^mv -f -- '[^']+' '([^']+)'$/m.exec(run)?.[1];
    if (!started?.[1] || !started[2] || !started[3] || !exit) throw invalid();
    const words = [...started[1].matchAll(/'((?:[^']|'"'"')*)'/g)].map((word) =>
      (word[1] ?? "").replaceAll(`'"'"'`, "'"),
    );
    this.backgroundCommand = words.at(-1);
    // Unscripted, a background command echoes its last argument like process_exec does.
    const background = this.background ?? { stdout: `${words.at(-1) ?? ""}\n`, code: 0 };
    this.write(started[2], background.stdout);
    this.write(started[3], background.stderr ?? "");
    this.running = { exit, code: background.code, polls: background.polls ?? 1 };
    return { app_id: "app-1", status: "launched", stdio: "null" };
  }
}
