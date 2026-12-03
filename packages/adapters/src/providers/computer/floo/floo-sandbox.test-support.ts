import { deferred } from "@rakazo/core/test-async";
import { vi } from "vitest";
import { execComputerShell } from "../../../computers/sandbox/exec-computer.test-support.js";
import type {
  FlooProcess,
  FlooSandbox,
  FlooSandboxOptions,
  FlooSandboxSdk,
} from "./floo-sandbox.js";
import { FlooSandboxProvider, IMAGE_USER } from "./floo-sandbox.js";

function notFound(id: string) {
  return Object.assign(new Error(`sandbox ${id} not found`), { name: "NotFoundError" });
}

/** A command that answers at once with what `answer` says. */
function finishedProcess(
  answer: (input: Buffer) => { stdout?: Buffer; stderr?: Buffer; code: number },
): FlooProcess {
  const input: Buffer[] = [];
  const stdinDone = deferred<void>();
  const result = stdinDone.promise.then(() => answer(Buffer.concat(input)));
  const stream = (pick: "stdout" | "stderr") =>
    new ReadableStream<Uint8Array>({
      async start(controller) {
        const out = (await result)[pick];
        if (out?.length) controller.enqueue(new Uint8Array(out));
        controller.close();
      },
    });
  return {
    stdin: new WritableStream<Uint8Array>({
      write: (chunk) => void input.push(Buffer.from(chunk)),
      close: () => stdinDone.resolve(),
    }),
    stdout: stream("stdout"),
    stderr: stream("stderr"),
    wait: async () => (await result).code,
    kill: vi.fn(async () => {}),
  };
}

/** floo's sandboxes in memory, running commands in the shared exec shell. */
export function emulatedFloo(options: Partial<FlooSandboxOptions> = {}) {
  const shell = execComputerShell();
  const sandboxes = new Map<
    string,
    FlooSandbox & { tags: Record<string, string>; paused: boolean; exitCode: number | null }
  >();
  let created = 0;
  const make = (tags: Record<string, string>) => {
    const sandboxId = `sb-${++created}`;
    const sandbox = {
      sandboxId,
      tags,
      paused: false,
      exitCode: null as number | null,
      exec: vi.fn(async (command: string[]) => {
        if (sandbox.exitCode !== null) throw notFound(sandboxId);
        if (command.slice(0, IMAGE_USER.length).join(" ") !== IMAGE_USER.join(" "))
          throw new Error("commands must run as the image user");
        sandbox.paused = false;
        const argv = command.slice(IMAGE_USER.length);
        return finishedProcess((input) => {
          const { stdout, stderr, code = 0 } = shell.run(argv, input);
          return {
            stdout: stdout === undefined ? undefined : Buffer.from(stdout),
            stderr: stderr === undefined ? undefined : Buffer.from(stderr),
            code,
          };
        });
      }),
      poll: vi.fn(async () => sandbox.exitCode),
      getTags: vi.fn(async () => sandbox.tags),
      tunnels: vi.fn(async () => ({ 6100: { url: `https://${sandboxId}.tunnel.test` } })),
      experimentalPause: vi.fn(async () => {
        sandbox.paused = true;
      }),
      experimentalResume: vi.fn(async () => {
        sandbox.paused = false;
      }),
      terminate: vi.fn(async () => {
        sandbox.exitCode = 137;
      }),
    };
    sandboxes.set(sandboxId, sandbox);
    return sandbox;
  };
  const sdk: FlooSandboxSdk = {
    create: vi.fn(async (request) => make(request.tags)),
    fromId: vi.fn(async (sandboxId: string) => {
      const sandbox = sandboxes.get(sandboxId);
      if (!sandbox) throw notFound(sandboxId);
      return sandbox;
    }),
  };
  return {
    sandboxes,
    sdk,
    shell,
    provider: new FlooSandboxProvider(
      { apiKey: "test-floo-key", readyTimeoutMs: 1_000, ...options },
      sdk,
    ),
  };
}
