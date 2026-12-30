import type { UnreferencedMachineRecords } from "@rakazo/adapter-kit";
import { parse } from "shell-quote";
import { TarReader } from "../../../computers/sandbox/exec-computer.js";
import { fakeWorkspaceArchive } from "../../../computers/sandbox/remote-desktop-sandbox.test-support.js";
import { findEntryRecord } from "../../../computers/sandbox/workspace-shell.test-support.js";
import {
  desktopCommandResponder,
  simpleCommand,
} from "../../../computers/screens/linux-desktop.test-support.js";
import type { DigitalOceanFetch } from "./digitalocean-api.js";
import { DigitalOceanSandboxProvider } from "./digitalocean-sandbox.js";

interface EmulatedSession {
  status: string;
  configId: string;
  files: Map<string, { content: Uint8Array; mode: number }>;
  respond: ReturnType<typeof desktopCommandResponder>;
}

type Output = { exitCode: number; stdout: Uint8Array | string; stderr?: string };

/**
 * The Harness Runtime REST API in memory: configs, sessions and their lifecycle, and streamed
 * exec. Its shell understands only what the adapter sends: desktop runtime scripts, tar and
 * chunked uploads, cat, mkdir, find, stat, chmod, `env`, `echo` and `printenv`.
 */
export class DigitalOceanEmulator {
  readonly configs = new Map<string, { name: string; manifest: string }>();
  readonly sessions = new Map<string, EmulatedSession>();
  /** Every request, as `METHOD /path`, in order. */
  readonly requests: string[] = [];
  /** Every exec's argv, in order. */
  readonly execs: Array<{ argv: string[]; stdin?: string }> = [];
  /** Refuses with 429 each request, as `METHOD /path`, this answers true for. */
  rateLimits: (request: string) => boolean = () => false;
  /** How many reads of a new session report it still provisioning. */
  provisioningReads = 0;
  /** Sizes the account's tier may not start, as DigitalOcean refuses them for a new account. */
  readonly tierRefusedSizes = new Set<string>();
  private sequence = 0;

  readonly fetch: DigitalOceanFetch = async (input, init) => {
    const url = new URL(input);
    const path = url.pathname.replace("/v2/harness-runtime", "");
    const method = init.method ?? "GET";
    this.requests.push(`${method} ${path}`);
    if (init.headers && (init.headers as Record<string, string>).authorization !== "Bearer test-do")
      return json(401, { id: "unauthorized", message: "Unable to authenticate you." });
    if (this.rateLimits(`${method} ${path}`)) {
      return new Response(JSON.stringify({ id: "too_many_requests" }), {
        status: 429,
        headers: { "retry-after": "7" },
      });
    }
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    if (path === "/configs" && method === "GET") {
      const search = url.searchParams.get("search") ?? "";
      return json(200, {
        configs: [...this.configs]
          .filter(([, config]) => config.name.includes(search))
          .map(([id, config]) => ({ id, name: config.name })),
      });
    }
    if (path === "/configs" && method === "POST") {
      if ([...this.configs.values()].some((config) => config.name === body.name))
        return json(409, { id: "conflict" });
      const id = `config-${++this.sequence}`;
      this.configs.set(id, { name: body.name, manifest: body.manifest_yaml });
      return json(201, { config: { id, name: body.name } });
    }
    if (path === "/sessions" && method === "POST") {
      const config = this.configs.get(body.config_id);
      if (!config) return json(404, { id: "not_found" });
      const size = config.manifest.match(/^size: (.+)$/m)?.[1];
      if (size && this.tierRefusedSizes.has(size)) return json(403, { id: "forbidden" });
      const id = `session-${++this.sequence}`;
      this.sessions.set(id, {
        status: "SESSION_STATUS_PROVISIONING",
        configId: body.config_id,
        files: new Map(),
        respond: desktopCommandResponder(),
      });
      return json(200, { session: { session_id: id, status: "SESSION_STATUS_PROVISIONING" } });
    }
    const match = path.match(/^\/sessions\/([^/]+)(\/.*)?$/);
    const session = match && this.sessions.get(decodeURIComponent(match[1]!));
    if (!match || !session) return json(404, { id: "not_found" });
    const id = decodeURIComponent(match[1]!);
    const action = match[2] ?? "";
    const reply = () => json(200, { session: { session_id: id, status: session.status } });
    if (action === "" && method === "GET") {
      if (session.status === "SESSION_STATUS_PROVISIONING" && this.provisioningReads-- <= 0)
        session.status = "SESSION_STATUS_READY";
      return reply();
    }
    if (action === "" && method === "DELETE") {
      this.sessions.delete(id);
      return new Response(null, { status: 204 });
    }
    if (action === "/pause") {
      session.status = "SESSION_STATUS_PAUSED";
      return new Response(null, { status: 204 });
    }
    if (action === "/resume") {
      session.status = "SESSION_STATUS_READY";
      return new Response(null, { status: 204 });
    }
    if (action === "/sandbox/exec") {
      // Like DigitalOcean, a command wakes a paused sandbox.
      session.status = "SESSION_STATUS_READY";
      const stdin = body.stdin ? Buffer.from(body.stdin, "base64") : Buffer.alloc(0);
      this.execs.push({ argv: body.argv, ...(stdin.length && { stdin: stdin.toString() }) });
      return eventStream(this.run(session, body.argv, stdin));
    }
    return json(404, { id: "not_found" });
  };

  private run(session: EmulatedSession, argv: string[], stdin: Buffer): Output {
    const [program, ...args] = argv;
    if (program === "bash" && args[0] === "-c" && args[1]?.startsWith("set -a; . /dev/stdin")) {
      const env: Record<string, string> = {};
      for (const line of stdin.toString().split("\n").filter(Boolean)) {
        const [assignment] = parse(line);
        if (typeof assignment !== "string") continue;
        const at = assignment.indexOf("=");
        env[assignment.slice(0, at)] = assignment.slice(at + 1);
      }
      return this.shell(session, args[3]!, env);
    }
    if (program === "bash" && args[0] === "-c") return this.shell(session, args[1]!, {});
    if (program === "cat") {
      const file = session.files.get(args.at(-1)!);
      return file
        ? { exitCode: 0, stdout: file.content }
        : { exitCode: 1, stdout: "", stderr: "cat: No such file or directory\n" };
    }
    if (program === "sh" && args[1]?.includes("cat >")) {
      const staged = args.at(-1)!;
      const before = args[1].includes(">>") ? (session.files.get(staged)?.content ?? []) : [];
      session.files.set(staged, {
        content: Buffer.concat([Buffer.from(before), stdin]),
        mode: 0o600,
      });
      return { exitCode: 0, stdout: "" };
    }
    if (program === "tar") {
      const source = args.at(-1)!;
      const archive =
        source === "-" ? stdin : Buffer.from(session.files.get(source)?.content ?? []);
      const reader = new TarReader(64 * 1024 * 1024);
      for (const file of reader.push(archive))
        session.files.set(`/${file.path}`, {
          content: file.content,
          mode: file.executable ? 0o700 : 0o600,
        });
      return { exitCode: 0, stdout: "" };
    }
    return { exitCode: 127, stdout: "", stderr: `${program}: not found\n` };
  }

  private shell(session: EmulatedSession, command: string, env: Record<string, string>): Output {
    const ok = (stdout = "") => ({ exitCode: 0, stdout });
    const desktop = session.respond(command) ?? fakeWorkspaceArchive(command, session.files);
    if (desktop) return desktop;
    const parsed = parse(command, (name) => env[name] ?? "");
    const argv = parsed.filter((token): token is string => typeof token === "string");
    if (argv[0] === "rm") {
      for (const path of argv.slice(2)) session.files.delete(path);
      return ok();
    }
    if (argv[0] === "mkdir") return ok();
    if (argv[0] === "chmod") {
      for (const path of argv.slice(3)) {
        const file = session.files.get(path);
        if (file) file.mode = argv[1] === "700" ? 0o700 : 0o600;
      }
      return ok();
    }
    if (argv[0] === "stat") {
      const file = session.files.get(argv.at(-1)!);
      if (!file) return { exitCode: 1, stdout: "", stderr: "stat: No such file or directory\n" };
      return ok(`${file.content.byteLength} ${file.mode.toString(8)}\n`);
    }
    if (argv[0] === "find") return ok(listing(session, argv[1]!));
    // Scripts with shell operators are setup the emulator has no state for.
    if (argv.length !== parsed.length || argv[0] === "bash") return ok();
    const { exitCode = 0, stdout = "" } = simpleCommand(argv, env);
    return { exitCode, stdout };
  }
}

/** `find -printf FIND_ENTRY_FORMAT` over the emulated files, directories implied by their paths. */
function listing(session: EmulatedSession, directory: string): string {
  const entries = new Map<string, string>();
  for (const [path, file] of session.files) {
    if (!path.startsWith(`${directory}/`)) continue;
    const [name, ...rest] = path.slice(directory.length + 1).split("/");
    entries.set(
      name!,
      rest.length
        ? findEntryRecord("d", 4096, "755", name!)
        : findEntryRecord("f", file.content.byteLength, file.mode, name!),
    );
  }
  return [...entries.values()].join("");
}

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function eventStream({ exitCode, stdout, stderr = "" }: Output) {
  const events = [
    ["stdout", Buffer.from(stdout)],
    ["stderr", Buffer.from(stderr)],
  ]
    .filter(([, data]) => (data as Buffer).byteLength)
    .map(
      ([event, data]) =>
        `event: ${event}\ndata: ${JSON.stringify({ data: (data as Buffer).toString("base64") })}\n\n`,
    );
  events.push(`event: exit\ndata: ${JSON.stringify({ exit_code: exitCode, duration_ms: 1 })}\n\n`);
  return new Response(events.join(""), { headers: { "content-type": "text/event-stream" } });
}

/** The real DigitalOcean adapter over the in-memory API. */
export function emulatedDigitalOcean(
  emulator = new DigitalOceanEmulator(),
  machines?: UnreferencedMachineRecords,
) {
  return {
    emulator,
    provider: new DigitalOceanSandboxProvider(
      { token: "test-do", unreferencedMachines: machines },
      emulator.fetch,
    ),
  };
}
