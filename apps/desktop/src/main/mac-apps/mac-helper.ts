import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { spawn } from "node:child_process";

/** The helper's codes: `native/mac-apps/main.swift` lists them. */
export type MacHelperAnswer = { ok: true; data: unknown } | { ok: false; error: string };

const MAX_ANSWER_BYTES = 4 * 1024 * 1024;
/** Long enough for the macOS permission prompt, which waits on the person. */
export const MAC_HELPER_TIMEOUT_MS = 90_000;
const FAILED: MacHelperAnswer = { ok: false, error: "failed" };

// JXA runs outside Electron. Clip to the contract's UTF-16 budget without half a pair.
export const SCRIPT_TEXT = `
  const clip = (text, limit) => {
    const end = text.charCodeAt(limit - 1);
    return text.slice(0, end >= 0xd800 && end <= 0xdbff ? limit - 1 : limit);
  };
  const short = (value) => clip(String(value || ""), 512);
`;

/**
 * Spawns a fixed JavaScript for Automation script in place of the helper, for an app with no
 * framework API. The script answers as the helper does, so `runMacHelper` runs it too.
 */
export const macScript = (script: string) => (args: string[]) =>
  spawn("/usr/bin/osascript", ["-l", "JavaScript", "-e", script, ...args], {
    stdio: "pipe",
    timeout: MAC_HELPER_TIMEOUT_MS,
  });

/** Runs `rakazo-mac-apps <app> <command>` with `input` on stdin and reads its one JSON line. */
export function runMacHelper(
  spawnHelper: (args: string[]) => ChildProcessWithoutNullStreams,
  app: string,
  command: string,
  input: unknown,
  /** A helper that will not start, or answers in a shape it never writes, is a build fault. */
  report: (error: unknown) => void,
  signal?: AbortSignal,
): Promise<MacHelperAnswer> {
  if (signal?.aborted) return Promise.resolve(FAILED);
  return new Promise((resolve) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawnHelper([app, command]);
    } catch (error) {
      report(error);
      resolve(FAILED);
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (answer: MacHelperAnswer) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", cancel);
      resolve(answer);
    };
    const cancel = () => {
      child.kill();
      finish(FAILED);
    };
    signal?.addEventListener("abort", cancel, { once: true });
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_ANSWER_BYTES) chunks.push(chunk);
      else {
        child.kill();
        finish(FAILED);
      }
    });
    // Diagnostics only; an unread pipe would eventually block the helper.
    child.stderr.resume();
    // EPIPE when the helper exits before reading its input, as it does for an unknown command.
    // Its answer still arrives on stdout, and `close` settles the outcome.
    child.stdin.on("error", () => undefined);
    child.on("error", (error) => {
      report(error);
      finish(FAILED);
    });
    child.on("close", (code) => {
      if (code !== 0) return finish(FAILED);
      const answer = parseAnswer(Buffer.concat(chunks));
      if (!answer)
        report(new Error(`Unreadable answer from the Mac apps helper (${app} ${command})`));
      finish(answer ?? FAILED);
    });
    child.stdin.end(JSON.stringify(input ?? {}));
  });
}

function parseAnswer(output: Buffer): MacHelperAnswer | null {
  try {
    const answer = JSON.parse(output.toString("utf8")) as Record<string, unknown> | null;
    if (answer && Object.hasOwn(answer, "ok")) return { ok: true, data: answer.ok };
    if (typeof answer?.error === "string") return { ok: false, error: answer.error };
  } catch {
    // Read as unreadable below.
  }
  return null;
}
