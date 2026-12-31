import { randomUUID } from "node:crypto";
import path from "node:path";
import type { BoxSize, BoxState, CommandState } from "@cubicle-hq/sdk";
import { Cubicle } from "@cubicle-hq/sdk";
import type { UnreferencedMachineRecords } from "@rakazo/adapter-kit";
import { withAbort } from "@rakazo/core";
import { deferred } from "@rakazo/core/test-async";
import { parse } from "shell-quote";
import { fakeWorkspaceArchive } from "../../../computers/sandbox/remote-desktop-sandbox.test-support.js";
import {
  desktopCommandResponder,
  simpleCommand,
} from "../../../computers/screens/linux-desktop.test-support.js";
import { CubicleSandboxProvider } from "./cubicle-sandbox.js";

interface EmulatedCommand {
  id: string;
  argv: string[];
  state: CommandState;
  exitCode: number | null;
  failure: string | null;
  outputTruncated: boolean;
  startedAt: string | null;
  stdout: string;
  stderr: string;
}

interface EmulatedBox {
  id: string;
  state: BoxState;
  memorySaved: boolean;
  failure: string | null;
  size: BoxSize;
  baseImage: string;
  labels: Record<string, string>;
  pauseOnIdleSeconds: number | null;
  files: Map<string, { content: Uint8Array; mode: number }>;
  /** Whether each published port is public. */
  previews: Map<number, boolean>;
  commands: Map<string, EmulatedCommand>;
  idempotentCommands: Map<string, EmulatedCommand>;
  respond: ReturnType<typeof desktopCommandResponder>;
}

interface CommandBody {
  argv: string[];
  cwd?: string;
  env?: Record<string, string>;
  timeoutSeconds: number;
}

type Outcome = Partial<
  Pick<EmulatedCommand, "state" | "exitCode" | "stdout" | "stderr" | "startedAt">
> & {
  failure?: string;
  outputTruncated?: boolean;
};

/** One refusal, in the shape of the API's error body. */
export interface Refusal {
  status: number;
  code: string;
  reason?: string;
  errno?: string;
}

/**
 * In-memory Cubicle API behind the real SDK, so the SDK's requests, waits and errors and the
 * adapter's translation of them all run offline. Its shell understands only what the adapter
 * sends. Like Cubicle, it enforces command JSON/env limits, refuses commands and files on a
 * computer that is not running, refuses memory pause while not running, and refuses shrinking.
 */
export class CubicleEmulator {
  readonly boxes = new Map<string, EmulatedBox>();
  /** Every state change and command request the adapter made, in order. */
  readonly requests: string[] = [];
  /** The text of every command that ran, in order. */
  readonly commands: string[] = [];
  /** What the API records for a command, which it keeps for days. */
  readonly recordedArgv: string[][] = [];
  /** Commands matching this never exit on their own; they end on cancel or at their deadline. */
  hangs: (command: string) => boolean = () => false;
  /** When true, hanging commands never reach server-side timeout (simulating a stalled node). */
  stalls = false;
  /** Replaces the result of a command. */
  outcome: (command: string) => Outcome | undefined = () => undefined;
  /** Refuses a request, named as in `requests`; an Error is a lost connection. */
  refuses: (request: string) => Refusal | Error | undefined = () => undefined;
  /** Resolved when a command that hangs ends, by id. */
  private readonly endings = new Map<string, ReturnType<typeof deferred<void>>>();
  /** The next start fails, as one whose saved memory cannot be resumed does. */
  startFails = false;
  /** The next start sees the Box vanish mid-wait (404 on poll). */
  startDeletes = false;

  readonly fetch = async (input: string, init: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const [, , , id, area, name, action] = url.pathname.split("/").map(decodeURIComponent);
    const method = init.method ?? "GET";
    const followOff =
      area === "commands" &&
      (action === "stdout" || action === "stderr") &&
      url.searchParams.get("follow") === "false";
    const label = [
      method,
      area,
      area === "commands" && name ? (action ?? "read") : name,
      followOff ? "follow=false" : undefined,
    ]
      .filter(Boolean)
      .join(" ");
    this.requests.push(label);
    const refusal = this.refuses(label);
    if (refusal instanceof Error) throw refusal;
    if (refusal) return refuse(refusal);
    const body = typeof init.body === "string" ? JSON.parse(init.body) : init.body;
    if (!id) return json(this.create(body), 201);
    const box = this.boxes.get(id);
    if (!box) return refuse({ status: 404, code: "not_found" });
    if (area === "previews") return this.preview(box, method, body, Number(name));
    if (area === "commands" || area === "files") {
      if (box.state !== "running" && (area === "files" || !name))
        return refuse({ status: 409, code: "conflict", reason: "box_not_running" });
      const idempotencyKey = new Headers(init.headers).get("idempotency-key") ?? undefined;
      return area === "files"
        ? this.file(box, method, name, url.searchParams.get("path")!, body)
        : this.command(
            box,
            body,
            name,
            action,
            init.signal ?? undefined,
            !followOff,
            idempotencyKey,
          );
    }
    if (method === "DELETE") {
      this.boxes.delete(id);
      return new Response(null, { status: 204 });
    }
    if (method === "POST") {
      const refused = this.change(box, area!, body);
      if (refused) return refuse(refused);
    }
    return json(info(box));
  };

  private create(body: Partial<EmulatedBox>) {
    const box: EmulatedBox = {
      id: randomUUID(),
      state: "running",
      memorySaved: false,
      failure: null,
      size: body.size ?? "default",
      baseImage: body.baseImage ?? "debian-desktop",
      labels: body.labels ?? {},
      pauseOnIdleSeconds: body.pauseOnIdleSeconds ?? null,
      files: new Map(),
      previews: new Map(),
      commands: new Map(),
      idempotentCommands: new Map(),
      respond: desktopCommandResponder(),
    };
    this.boxes.set(box.id, box);
    return info(box);
  }

  private change(
    box: EmulatedBox,
    action: string,
    body: { includeMemory?: boolean; size?: BoxSize },
  ): Refusal | undefined {
    if (action === "start" && this.startDeletes) {
      this.startDeletes = false;
      box.state = "starting";
      setTimeout(() => this.boxes.delete(box.id), 0).unref();
    } else if (action === "start" && this.startFails) {
      this.startFails = false;
      box.state = "failed";
      box.failure = "Saved memory was already consumed";
    } else if (action === "start" || action === "restart") {
      box.state = "running";
      box.failure = null;
      box.memorySaved = false;
    } else if (action === "pause") {
      const includeMemory = body.includeMemory !== false;
      const canSaveMemory =
        box.state === "running" ||
        ((box.state === "pausing" || box.state === "paused") && box.memorySaved);
      if (includeMemory && !canSaveMemory)
        return { status: 409, code: "conflict", reason: "box_not_running" };
      box.state = "paused";
      box.memorySaved = includeMemory;
    } else if (action === "resize") {
      const order: BoxSize[] = ["small", "default", "large", "xlarge"];
      if (order.indexOf(body.size!) < order.indexOf(box.size))
        return { status: 400, code: "invalid_request" };
      box.size = body.size!;
      box.memorySaved = false;
    }
    return undefined;
  }

  private preview(
    box: EmulatedBox,
    method: string,
    body: { port?: number; public: boolean } | undefined,
    named: number,
  ) {
    if (method === "GET") {
      const items = [...box.previews].map(([port, isPublic]) => ({
        port,
        public: isPublic,
        url: `https://${previewHost(box.id)}`,
        createdAt: new Date().toISOString(),
        expiresAt: null,
      }));
      return json({ items, next: null });
    }
    const port = body?.port ?? named;
    if (method === "PATCH" && !box.previews.has(port))
      return refuse({ status: 404, code: "not_found" });
    box.previews.set(port, body!.public);
    return json({ port, public: body!.public, url: `https://${previewHost(box.id)}` });
  }

  private async file(
    box: EmulatedBox,
    method: string,
    action: string | undefined,
    filePath: string,
    body: unknown,
  ) {
    if (method === "PUT") {
      const content = new Uint8Array(await new Response(body as BodyInit).arrayBuffer());
      const entry = { content, mode: 0o600 };
      box.files.set(filePath, entry);
      return json(fileRecord(filePath, entry));
    }
    if (method === "DELETE") {
      return box.files.delete(filePath)
        ? new Response(null, { status: 204 })
        : refuse({ status: 404, code: "not_found", errno: "ENOENT" });
    }
    if (action === "list") {
      const prefix = filePath.endsWith("/") ? filePath : `${filePath}/`;
      const items = [];
      const dirs = new Set<string>();
      for (const [stored, entry] of box.files) {
        if (!stored.startsWith(prefix)) continue;
        const rest = stored.slice(prefix.length);
        const slash = rest.indexOf("/");
        if (slash === -1) {
          items.push(fileRecord(stored, entry));
        } else {
          const dir = rest.slice(0, slash);
          if (!dirs.has(dir)) {
            dirs.add(dir);
            items.push({
              name: dir,
              path: `${prefix}${dir}`,
              type: "dir",
              size: 0,
              mode: "0755",
              modifiedAt: new Date().toISOString(),
            });
          }
        }
      }
      return json({ items, next: null });
    }
    const file = box.files.get(filePath);
    if (!file) return refuse({ status: 404, code: "not_found", errno: "ENOENT" });
    return action === "info"
      ? json(fileRecord(filePath, file))
      : new Response(new Uint8Array(file.content));
  }

  private async command(
    box: EmulatedBox,
    body: CommandBody,
    id: string | undefined,
    action: string | undefined,
    signal: AbortSignal | undefined,
    follow: boolean,
    idempotencyKey: string | undefined,
  ) {
    if (!id) {
      if (Buffer.byteLength(JSON.stringify(body)) > 65_536)
        return refuse({ status: 413, code: "payload_too_large" });
      if (body.env && invalidEnv(body.env)) return refuse({ status: 400, code: "invalid_request" });
      if (idempotencyKey && box.idempotentCommands.has(idempotencyKey))
        return json(box.idempotentCommands.get(idempotencyKey)!, 202);
      const started = this.start(box, body);
      if (idempotencyKey) box.idempotentCommands.set(idempotencyKey, started);
      return json(started, 202);
    }
    const command = box.commands.get(id)!;
    if (action === "cancel" && command.state === "running") this.end(command, "cancelled");
    if (action !== "stdout" && action !== "stderr") return json(command);
    const output = new TextEncoder().encode(command[action]);
    if (!follow) return new Response(output);
    // A followed stream sends what there is, and ends with its command.
    return new Response(
      new ReadableStream({
        start: async (stream) => {
          if (output.byteLength) stream.enqueue(output);
          await withAbort(this.endings.get(command.id)?.promise ?? Promise.resolve(), signal).then(
            () => stream.close(),
            (error: unknown) => stream.error(error),
          );
        },
      }),
    );
  }

  private start(box: EmulatedBox, body: CommandBody): EmulatedCommand {
    const { RAKAZO_COMMAND: inline, ...env } = body.env ?? {};
    const script = body.argv[3];
    const text = inline ?? new TextDecoder().decode(box.files.get(script!)!.content);
    const override = this.outcome(text);
    // Simulate a command that never spawned bash (missing cwd or startedAt: null).
    const failedToSpawn =
      override?.startedAt === null ||
      (override?.exitCode === 127 && !override.stderr && !override.stdout);
    if (script && !failedToSpawn) box.files.delete(script);
    this.commands.push(text);
    this.recordedArgv.push(body.argv);
    const command: EmulatedCommand = {
      id: randomUUID(),
      argv: body.argv,
      state: "running",
      exitCode: null,
      failure: null,
      outputTruncated: false,
      startedAt: new Date().toISOString(),
      stdout: "",
      stderr: "",
    };
    box.commands.set(command.id, command);
    if (this.hangs(text)) {
      this.endings.set(command.id, deferred<void>());
      command.stdout = override?.stdout ?? "";
      if (!this.stalls) {
        setTimeout(() => {
          if (command.state === "running") this.end(command, "timeout");
        }, body.timeoutSeconds * 1000).unref();
      }
    } else {
      Object.assign(command, {
        state: "complete",
        ...(override ?? this.shell(box, text, env)),
      });
    }
    return command;
  }

  private end(command: EmulatedCommand, state: "cancelled" | "timeout") {
    Object.assign(command, { state, failure: state });
    this.endings.get(command.id)?.resolve();
  }

  private shell(box: EmulatedBox, command: string, env: Record<string, string>): Outcome {
    const ok = (stdout = "") => ({ exitCode: 0, stdout });
    const known = box.respond(command) ?? fakeWorkspaceArchive(command, box.files);
    if (known) return known;
    const parsed = parse(command, (name) => env[name] ?? "");
    const argv = parsed.filter((token): token is string => typeof token === "string");
    const file = box.files.get(argv.at(-1) ?? "");
    if (argv[0] === "chmod") {
      if (file) file.mode = Number.parseInt(argv[1]!, 8);
      return ok();
    }
    // Scripts with shell operators are setup the emulator has no state for.
    if (argv.length !== parsed.length || argv[0] === "bash") return ok();
    return { exitCode: 0, ...simpleCommand(argv, env) };
  }
}

export const previewHost = (id: string) => `${id.slice(0, 8)}.preview.cubicle.test`;

function invalidEnv(env: Record<string, string>): boolean {
  const entries = Object.entries(env);
  if (entries.length > 128 || JSON.stringify(env).length > 65_536) return true;
  return entries.some(([, value]) => value.length > 32_768 || value.includes("\0"));
}

function fileRecord(filePath: string, entry: { content: Uint8Array; mode: number }) {
  return {
    name: path.posix.basename(filePath),
    path: filePath,
    type: "file" as const,
    size: entry.content.byteLength,
    mode: entry.mode.toString(8).padStart(4, "0"),
    modifiedAt: new Date().toISOString(),
  };
}

const info = ({ files: _f, previews: _p, commands: _c, respond: _r, ...box }: EmulatedBox) => ({
  ...box,
  name: box.id.slice(0, 8),
  org: { id: "org-1", name: "Example" },
});

const json = (value: unknown, status = 200) => Response.json(value, { status });

const refuse = ({ status, ...error }: Refusal) =>
  Response.json({ error: { message: `refused: ${error.code}`, ...error } }, { status });

/** The real adapter over the real SDK, answered by the emulator. */
export function emulatedCubicle(
  emulator = new CubicleEmulator(),
  unreferencedMachines?: UnreferencedMachineRecords,
) {
  const apiKey = "test-cubicle-key";
  const provider = () =>
    new CubicleSandboxProvider(
      {
        apiKey,
        unreferencedMachines,
        onUnsafeStop: async () => {
          emulator.requests.push("fence");
        },
      },
      async () =>
        new Cubicle({
          apiKey,
          apiUrl: "https://api.cubicle.test",
          fetch: emulator.fetch,
          maxRetries: 0,
          pollIntervalMs: 1,
          maxPollsPerSecond: 1000,
        }),
    );
  return { emulator, provider };
}
