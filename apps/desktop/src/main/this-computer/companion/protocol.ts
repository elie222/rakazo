import type { AuthAnswer, Registration } from "./auth.js";

export interface Host {
  start(): Promise<string | null>;
  registration(account: Registration | undefined, signal: AbortSignal): Promise<AuthAnswer>;
  stop(): Promise<void>;
}

type Command =
  | { id: number; command: "start" | "stop" }
  | { id: number; command: "signup"; account: Registration };

function parse(line: Buffer): Command | null {
  const raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line));
  if (!raw || !Number.isSafeInteger(raw.id) || raw.id < 1) return null;
  const { id, command, name, email, password } = raw;
  if ((command === "start" || command === "stop") && Object.keys(raw).length === 2)
    return { id, command };
  if (
    command !== "signup" ||
    Object.keys(raw).length !== 5 ||
    ![name, email, password].every((value) => typeof value === "string" && value.trim().length > 0)
  )
    return null;
  return { id, command, account: { name, email, password } };
}

const MAX_FRAME = 16 * 1024;

/** One owner per pipe. Stop and EOF cancel an in-flight start even when a download is stalled. */
export async function serveHost(
  input: AsyncIterable<Buffer>,
  send: (line: string) => void,
  create: () => Promise<Host | null>,
): Promise<void> {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let host: Host | null = null;
  const stop = () => host?.stop();
  let registrationOpen = false;
  let last = 0;
  let stopId: number | undefined;
  let active: Promise<void> | undefined;
  const reply = (id: number, status: string, origin?: string, registrationOpen?: boolean) => {
    if (!signal.aborted) send(`${JSON.stringify({ id, status, origin, registrationOpen })}\n`);
  };
  async function run(command: Command) {
    const { id } = command;
    if (command.command === "signup") {
      if (!host || !registrationOpen) return reply(id, "unavailable");
      return reply(id, await host.registration(command.account, signal));
    }
    registrationOpen = false;
    host ??= await create();
    if (signal.aborted || !host) return reply(id, "unavailable");
    const origin = await host.start();
    if (signal.aborted || !origin) return reply(id, "failed");
    const access = await host.registration(undefined, signal);
    if (access !== "open" && access !== "closed") return reply(id, "failed");
    registrationOpen = access === "open";
    reply(id, "ready", origin, registrationOpen);
  }
  let pending = Buffer.alloc(0);
  try {
    for await (const chunk of input) {
      let offset = 0;
      while (offset < chunk.length) {
        const eol = chunk.indexOf(10, offset);
        const end = eol === -1 ? chunk.length : eol;
        if (pending.length + end - offset > MAX_FRAME) return;
        pending = Buffer.concat([pending, chunk.subarray(offset, end)]);
        if (eol === -1) break;
        offset = end + 1;
        const command = parse(pending);
        pending = Buffer.alloc(0);
        if (!command || command.id <= last) return;
        last = command.id;
        if (command.command === "stop") {
          stopId = command.id;
          return;
        }
        if (active) {
          reply(command.id, "busy");
          continue;
        }
        active = run(command)
          .catch(() => reply(command.id, "failed"))
          .finally(() => {
            active = undefined;
          });
      }
    }
  } finally {
    lifetime.abort();
    await stop();
    await active;
    if (stopId) send(`${JSON.stringify({ id: stopId, status: "stopped" })}\n`);
  }
}
