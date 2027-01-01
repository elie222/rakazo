import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { MiniChatUpdate } from "./protocol.js";

export interface MiniChatPipe {
  write: (packet: MiniChatUpdate) => boolean;
  stop: () => void;
}

/** The helper never receives a server address, session cookie or the host's environment. */
export function startMiniChat(
  binary: string,
  receive: (value: unknown) => void,
  onFailure: () => void,
): MiniChatPipe {
  const { HOME, LANG, TMPDIR } = process.env;
  const child = spawn(binary, [], {
    stdio: ["pipe", "pipe", "ignore"],
    env: { HOME, LANG, TMPDIR },
  });
  let stopped = false;
  const lines = createInterface({ input: child.stdout });
  const deadline = setTimeout(fail, 8000);
  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(deadline);
    lines.close();
    child.stdin.destroy();
    child.kill();
  }
  function fail() {
    if (stopped) return;
    stop();
    onFailure();
  }
  child.once("error", fail);
  child.once("exit", fail);
  child.stdin.on("error", fail);
  child.stdout.on("error", fail);
  lines.on("line", (line) => {
    if (stopped) return;
    try {
      const packet: unknown = JSON.parse(line);
      if ((packet as { type?: unknown })?.type === "ready") clearTimeout(deadline);
      receive(packet);
    } catch {
      // A truncated line may contain a draft. Never log it.
      fail();
    }
  });
  return {
    stop,
    write(packet) {
      if (stopped || !child.stdin.writable) return false;
      // A stalled window must not retain an unbounded series of transcript snapshots.
      if (child.stdin.writableLength > 8 * 1024 * 1024) {
        fail();
        return false;
      }
      child.stdin.write(`${JSON.stringify(packet)}\n`);
      return true;
    },
  };
}
