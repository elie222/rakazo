import type { UnreferencedMachineRecords } from "@rakazo/adapter-kit";
import { withAbort } from "@rakazo/core";
import { parse } from "shell-quote";
import { fakeWorkspaceArchive } from "../../../computers/sandbox/remote-desktop-sandbox.test-support.js";
import {
  desktopCommandResponder,
  simpleCommand,
} from "../../../computers/screens/linux-desktop.test-support.js";
import type { GroundboxFetch } from "./groundbox-api.js";
import { GroundboxSandboxProvider } from "./groundbox-sandbox.js";

interface EmulatedSandbox {
  status: string;
  cpus: number;
  memoryGb: number;
  timeoutMinutes: number;
  metadata: Record<string, string>;
  files: Map<string, { content: Uint8Array; mode: number }>;
  /** Parts of a file sent in parts, until the last one lands. */
  uploads: Map<string, Uint8Array[]>;
  respond: ReturnType<typeof desktopCommandResponder>;
}

type Output = { exit_code: number; stdout: string; stderr: string; timed_out?: boolean };

/**
 * Groundbox's sandbox API in memory: sandboxes and their lifecycle, exec, and files. Its shell
 * understands only what the adapter sends: desktop runtime scripts, mkdir, chmod, find, stat, rm,
 * `env`, `echo` and `printenv`.
 */
export class GroundboxEmulator {
  readonly sandboxes = new Map<string, EmulatedSandbox>();
  /** The keys it accepts. */
  readonly keys = new Set(["gbx_test"]);
  /** How Groundbox words a missing file's 404. */
  missingFileMessage = "No such file or folder";
  /** Every request, as `METHOD /path`, in order. */
  readonly requests: string[] = [];
  /** Every exec's request body, in order. */
  readonly execs: Array<{ args: string[]; env?: Record<string, string>; timeout_s: number }> = [];
  /** Refuses with 429 each request, as `METHOD /path`, this answers true for. */
  rateLimits: (request: string) => boolean = () => false;
  /** How many reads of a new sandbox report it still starting. */
  startingReads = 0;
  /** The longest a sandbox may live, as on a team with partner credit and no card. */
  maxSandboxMinutes: number | undefined;
  /** Refuses to bring a paused sandbox back, as for one that has lived as long as free credit allows. */
  lifetimeEnded = false;
  /** The answer to the next exec, in place of running it. */
  nextExec: ((signal: AbortSignal | undefined) => Promise<Output>) | undefined;
  private sequence = 0;

  readonly fetch: GroundboxFetch = async (input, init) => {
    const url = new URL(input);
    const path = url.pathname.replace(/^\/v1/, "");
    const method = init.method ?? "GET";
    this.requests.push(`${method} ${path}`);
    const authorization = (init.headers as Record<string, string>).authorization ?? "";
    if (!this.keys.has(authorization.replace(/^Bearer /, "")))
      return error(401, "unauthorized", "Invalid API key");
    if (this.rateLimits(`${method} ${path}`))
      return new Response(
        JSON.stringify({ error: { code: "rate_limited", message: "Slow down" } }),
        {
          status: 429,
          headers: { "retry-after": "7" },
        },
      );
    const body =
      typeof init.body === "string"
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;
    if (path === "/sandboxes" && method === "POST") {
      const timeout = body!.timeout_minutes as number;
      if (this.maxSandboxMinutes !== undefined && timeout > this.maxSandboxMinutes)
        return json(402, {
          error: {
            code: "trial_limit",
            message: "Sandboxes live at most a day before a card",
            details: { limit: "sandbox_lifetime", max_sandbox_minutes: this.maxSandboxMinutes },
          },
        });
      const id = `sb_${String(++this.sequence).padStart(16, "0")}`;
      this.sandboxes.set(id, {
        status: "starting",
        cpus: body!.cpus as number,
        memoryGb: body!.memory_gb as number,
        timeoutMinutes: timeout,
        metadata: body!.metadata as Record<string, string>,
        files: new Map(),
        uploads: new Map(),
        respond: desktopCommandResponder(),
      });
      return this.view(id);
    }
    const match = path.match(/^\/sandboxes\/([^/]+)(\/.*)?$/);
    const id = match && decodeURIComponent(match[1]!);
    const sandbox = id ? this.sandboxes.get(id) : undefined;
    if (!id || !sandbox) return error(404, "not_found", `No sandbox ${id}`);
    const action = match![2] ?? "";
    if (action === "" && method === "GET") {
      if (sandbox.status === "starting" && this.startingReads-- <= 0) sandbox.status = "running";
      // A pause in progress settles by the next look.
      else if (sandbox.status === "pausing") {
        this.requests.push("pause settled");
        sandbox.status = "paused";
        return json(200, { ...(await this.view(id).json()), status: "pausing" });
      }
      return this.view(id);
    }
    if (action === "" && method === "DELETE") {
      sandbox.status = "stopped";
      return this.view(id);
    }
    if (action === "/resume" && this.lifetimeEnded)
      return json(402, {
        error: {
          code: "trial_limit",
          message: "This sandbox has run as long as it may before a card",
          details: { limit: "sandbox_lifetime", max_sandbox_minutes: 1440 },
        },
      });
    if (action === "/pause") sandbox.status = "paused";
    else if (action === "/resume" || action === "/start") sandbox.status = "running";
    if (action === "/pause" || action === "/resume" || action === "/start") return this.view(id);
    if (sandbox.status === "stopped") return error(404, "not_found", `No sandbox ${id}`);
    if (action === "/exec") {
      // Like Groundbox, a command wakes a paused sandbox.
      sandbox.status = "running";
      this.execs.push(body as never);
      const next = this.nextExec;
      this.nextExec = undefined;
      if (next) {
        // Like fetch, the request ends when its signal aborts.
        const pending = next(init.signal ?? undefined);
        const output = await (init.signal ? withAbort(pending, init.signal) : pending);
        return json(200, { duration_ms: 1, ...output });
      }
      const args = body!.args as string[];
      const output =
        args[0] === "bash" && args[1] === "-c"
          ? this.shell(sandbox, args[2]!, (body!.env as Record<string, string>) ?? {})
          : { exit_code: 127, stdout: "", stderr: `${args[0]}: not found\n` };
      return json(200, { duration_ms: 1, timed_out: false, ...output });
    }
    if (action === "/files") {
      const file = url.searchParams.get("path")!;
      if (method === "GET") {
        const found = sandbox.files.get(file);
        if (!found) return error(404, "not_found", `${this.missingFileMessage}: ${file}`);
        return new Response(Buffer.from(found.content), {
          headers: { "content-type": "application/octet-stream" },
        });
      }
      const bytes = new Uint8Array(init.body as Uint8Array);
      const total = url.searchParams.get("total_bytes");
      if (total === null) {
        sandbox.files.set(file, { content: bytes, mode: 0o644 });
        return json(200, { path: file, size_bytes: bytes.byteLength });
      }
      if (url.searchParams.get("offset") === "0") sandbox.uploads.set(file, []);
      const parts = sandbox.uploads.get(file)!;
      parts.push(bytes);
      const received = Buffer.concat(parts);
      if (received.byteLength === Number(total)) {
        sandbox.uploads.delete(file);
        sandbox.files.set(file, { content: new Uint8Array(received), mode: 0o644 });
      }
      return json(200, { path: file, size_bytes: received.byteLength });
    }
    return error(404, "not_found", "No such route");
  };

  private view(id: string) {
    const sandbox = this.sandboxes.get(id)!;
    return json(200, {
      id,
      status: sandbox.status,
      cpus: sandbox.cpus,
      memory_gb: sandbox.memoryGb,
      metadata: sandbox.metadata,
    });
  }

  private shell(sandbox: EmulatedSandbox, command: string, env: Record<string, string>): Output {
    const ok = (stdout = "") => ({ exit_code: 0, stdout, stderr: "" });
    const desktop = sandbox.respond(command) ?? fakeWorkspaceArchive(command, sandbox.files);
    if (desktop)
      return { exit_code: desktop.exitCode, stdout: desktop.stdout, stderr: desktop.stderr };
    const parsed = parse(command, (name) => env[name] ?? "");
    const argv = parsed.filter((token): token is string => typeof token === "string");
    if (argv[0] === "rm") {
      for (const path of argv.slice(2)) sandbox.files.delete(path);
      return ok();
    }
    if (argv[0] === "mkdir") return ok();
    if (argv[0] === "chmod") {
      for (const path of argv.slice(3)) {
        const file = sandbox.files.get(path);
        if (file) file.mode = argv[1] === "700" ? 0o700 : 0o600;
      }
      return ok();
    }
    if (argv[0] === "stat") {
      const file = sandbox.files.get(argv.at(-1)!);
      if (!file) return { exit_code: 1, stdout: "", stderr: "stat: No such file or directory\n" };
      return ok(`${file.content.byteLength} ${file.mode.toString(8)}\n`);
    }
    if (argv[0] === "find") return ok(listing(sandbox, argv[1]!));
    // Scripts with shell operators are setup the emulator has no state for.
    if (argv.length !== parsed.length || argv[0] === "bash") return ok();
    const { exitCode = 0, stdout = "" } = simpleCommand(argv, env);
    return { exit_code: exitCode, stdout, stderr: "" };
  }
}

/** `find -printf '%y %s %m %f\0'` over the emulated files, directories implied by their paths. */
function listing(sandbox: EmulatedSandbox, directory: string): string {
  const entries = new Map<string, string>();
  for (const [path, file] of sandbox.files) {
    if (!path.startsWith(`${directory}/`)) continue;
    const [name, ...rest] = path.slice(directory.length + 1).split("/");
    entries.set(
      name!,
      rest.length
        ? `d 4096 755 ${name}`
        : `f ${file.content.byteLength} ${file.mode.toString(8)} ${name}`,
    );
  }
  return [...entries.values()].map((entry) => `${entry}\0`).join("");
}

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function error(status: number, code: string, message: string) {
  return json(status, { error: { code, message } });
}

/** The real Groundbox adapter over the in-memory API. */
export function emulatedGroundbox(
  emulator = new GroundboxEmulator(),
  machines?: UnreferencedMachineRecords,
) {
  return {
    emulator,
    provider: new GroundboxSandboxProvider(
      { apiKey: "gbx_test", unreferencedMachines: machines },
      emulator.fetch,
    ),
  };
}
