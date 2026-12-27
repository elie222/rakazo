import { setImmediate } from "node:timers/promises";
import type { ProcessEvent } from "@rakazo/adapter-kit";
import { SandboxCwdMissingError } from "@rakazo/adapter-kit";
import { redactedRanges, redactSecrets } from "@rakazo/core";
import { BoundedCommandOutput, COMMAND_OUTPUT_OMITTED } from "@rakazo/core/node/sandbox-command";
import { automated } from "../../messaging/automated-messages.prompt.js";
import { shortenPlainText } from "../../runtime/context/context-selection.js";
import { TOOL_RESULT_TEXT_LIMIT } from "../../runtime/pi/pi-runtime-limits.js";
import { USE_TOOL } from "../../tools/bridge-tool-names.js";
import { redactShellStreams } from "./agent-environment.js";

/**
 * Device-code logins print a code and then wait. Once that output goes quiet,
 * return it while the process is still running so the bot can show the code.
 * Fast commands that exit inside this window are unchanged.
 */
export const SHELL_STREAM_IDLE_MS = 1_000;

/**
 * Other output often pauses briefly (a header before an API call), so wait longer before
 * returning a command that is still running, such as one waiting on a prompt.
 */
const SHELL_STREAM_QUIET_MS = 10_000;

// A device-code prompt prints a link and a code together. A link alone is ordinary progress
// output (`Fetching https://...`), so it does not end the wait. Device codes are usually groups
// such as ABCD-1234 or 1234-5678, or one token mixing letters and digits such as FZ8Q4X8BJ; a
// word (ERROR), a number or a short error code (E404) is not counted. A code in another shape
// returns after the longer wait.
const SIGN_IN_LINK = /https?:\/\/\S/;
const ONE_TIME_CODE =
  /\b[Cc]ode\b[\s:"'`]*(?:is\s+)?(?:[A-Z0-9]{4,}(?:-[A-Z0-9]{4,})+|(?=[A-Z0-9]*[A-Z])(?=[A-Z0-9]*\d)[A-Z0-9]{6,})\b/;
// A prompt is the latest output, so only the end of each stream is checked, which keeps long
// logs cheap. The link and the code may be on different streams.
const SIGN_IN_PROMPT_SCAN_CHARS = 4_000;
const SHELL_OUTPUT_HALF_CHARS = (256 * 1024) / 4;

function showsSignInPrompt(snapshot: ShellCommandSnapshot): boolean {
  const recent = [snapshot.stdout, snapshot.stderr];
  return (
    recent.some((stream) => SIGN_IN_LINK.test(stream)) &&
    recent.some((stream) => ONE_TIME_CODE.test(stream))
  );
}

export const SHELL_STILL_RUNNING_NOTICE =
  "Still running under the foreground timeout (pass background: true for long-running work). Tell the user any one-time code or sign-in URL in the output.";

export interface ShellCommandSnapshot {
  stdout: string;
  stderr: string;
}

export interface FinishedShellCommand extends ShellCommandSnapshot {
  code: number;
}

export interface RunningShellCommand extends ShellCommandSnapshot {
  code: null;
  running: true;
}

export type ShellCommandResult = FinishedShellCommand | RunningShellCommand;

export function isRunningShellCommand(result: unknown): result is RunningShellCommand {
  return (
    !!result &&
    typeof result === "object" &&
    (result as { running?: unknown }).running === true &&
    (result as { code?: unknown }).code === null
  );
}

export function formatFinishedShellCommand(result: FinishedShellCommand): string {
  // Delivered in the user's role after the turn, so marked as automated: models took
  // finished console output for the user replying.
  const parts = [automated("Shell command finished."), `exit code: ${result.code}`];
  if (result.stdout) parts.push(`stdout:\n${keepHeadAndTail(result.stdout)}`);
  if (result.stderr) parts.push(`stderr:\n${keepHeadAndTail(result.stderr)}`);
  return parts.join("\n");
}

// Build and install failures print last, so keep the tail as well as the head.
function keepHeadAndTail(text: string): string {
  return text.length > TOOL_RESULT_TEXT_LIMIT
    ? shortenPlainText(text, TOOL_RESULT_TEXT_LIMIT)
    : text;
}

/**
 * After the turn that first saw a still-running shell, hand the bot the final output of
 * commands that have exited. The turn that received the live output is skipped so the bot
 * can relay a device code before the process ends.
 *
 * A turn that called tools takes only the commands that already exited: the bot is still
 * working, and waiting here would also hold back the person's messages until the sandbox
 * command timeout. A turn that would otherwise end the run waits for the rest. A turn that
 * ended in a model error or an abort makes no further request, so nothing waits on it.
 */
export async function deliverFinishedShells(
  deliver: (text: string) => void,
  pending: Array<Promise<FinishedShellCommand>>,
  turn: {
    message?: { stopReason?: string };
    toolResults: Array<{ toolName?: string; details?: unknown }>;
  },
  signal?: AbortSignal,
): Promise<void> {
  if (pending.length === 0 || turnReturnedRunningShell(turn)) return;
  if (turn.message?.stopReason === "error" || turn.message?.stopReason === "aborted") return;
  const batch =
    turn.toolResults.length > 0 ? await takeExited(pending) : pending.splice(0, pending.length);
  const results = await Promise.all(batch.map((completion) => finishOrAbort(completion, signal)));
  const texts = results.filter((result): result is FinishedShellCommand => result !== undefined);
  if (texts.length === 0) return;
  deliver(texts.map((result) => formatFinishedShellCommand(result)).join("\n\n"));
}

/** Remove and return the commands that already exited, leaving the rest pending. */
async function takeExited(
  pending: Array<Promise<FinishedShellCommand>>,
): Promise<Array<Promise<FinishedShellCommand>>> {
  const exited = new Set<Promise<FinishedShellCommand>>();
  for (const completion of pending) {
    const mark = () => exited.add(completion);
    void completion.then(mark, mark);
  }
  // A settled promise runs its callbacks before the next macrotask; a running one does not.
  await setImmediate();
  const taken = pending.filter((completion) => exited.has(completion));
  pending.splice(0, pending.length, ...pending.filter((completion) => !exited.has(completion)));
  return taken;
}

function turnReturnedRunningShell(turn: {
  toolResults: Array<{ toolName?: string; details?: unknown }>;
}): boolean {
  return turn.toolResults.some(
    (result) =>
      (result.toolName === "shell" ||
        result.toolName === "user_computer_shell" ||
        result.toolName === USE_TOOL) &&
      isRunningShellCommand(result.details),
  );
}

async function finishOrAbort(
  completion: Promise<FinishedShellCommand>,
  signal?: AbortSignal,
): Promise<FinishedShellCommand | undefined> {
  if (signal?.aborted) return undefined;
  const settled = completion.then(
    (result) => result,
    (error: unknown) => ({
      stdout: "",
      stderr: error instanceof Error ? error.message : "command failed",
      code: 1,
    }),
  );
  if (!signal) return settled;
  let onAbort: (() => void) | undefined;
  return Promise.race([
    settled,
    new Promise<undefined>((resolve) => {
      if (signal.aborted) {
        resolve(undefined);
        return;
      }
      onAbort = () => resolve(undefined);
      signal.addEventListener("abort", onAbort, { once: true });
    }),
  ]).finally(() => {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  });
}

function redactCommandWindows(
  stdout: BoundedCommandOutput,
  stderr: BoundedCommandOutput,
  secrets: string[],
  withholdPartial: boolean,
): ShellCommandSnapshot {
  const out = stdout.windows;
  const err = stderr.windows;
  if (out.head === undefined && err.head === undefined) {
    return redactShellStreams({ stdout: out.tail, stderr: err.tail }, secrets, { withholdPartial });
  }
  // The run's secrets can grow while the command runs, so measure them on each snapshot.
  const margin = secrets.reduce((max, secret) => Math.max(max, secret.length - 1), 0);
  if (margin >= SHELL_OUTPUT_HALF_CHARS) {
    return {
      stdout: out.tail ? COMMAND_OUTPUT_OMITTED : "",
      stderr: err.tail ? COMMAND_OUTPUT_OMITTED : "",
    };
  }
  // Find matches before dropping the context at either cut. Move a cut past
  // any match it intersects in raw text, since redaction changes text lengths.
  const joinedText = out.tail + (err.head ?? err.tail);
  const start = out.head === undefined ? 0 : margin;
  const end = joinedText.length - (err.head === undefined ? 0 : margin);
  const [safeStart, safeEnd] = secretSafeWindow(joinedText, start, end, secrets);
  const joined = redactShellStreams(
    {
      stdout: out.tail.slice(safeStart, safeEnd),
      stderr: joinedText.slice(Math.max(out.tail.length, safeStart), safeEnd),
    },
    secrets,
    { withholdPartial },
  );
  const clipWindow = (text: string, start: number, end: number) => {
    const [safeStart, safeEnd] = secretSafeWindow(text, start, end, secrets);
    return text.slice(safeStart, safeEnd);
  };
  return {
    stdout:
      out.head === undefined
        ? joined.stdout
        : redactSecrets(clipWindow(out.head, 0, out.head.length - margin), secrets) +
          COMMAND_OUTPUT_OMITTED +
          joined.stdout,
    stderr:
      err.head === undefined
        ? joined.stderr
        : joined.stderr +
          COMMAND_OUTPUT_OMITTED +
          redactShellStreams(
            { stdout: "", stderr: clipWindow(err.tail, margin, err.tail.length) },
            secrets,
            { withholdPartial },
          ).stderr,
  };
}

function secretSafeWindow(text: string, start: number, end: number, secrets: string[]) {
  if (start === 0 && end === text.length) return [start, end] as const;
  for (const [matchStart, matchEnd] of redactedRanges(text, secrets)) {
    if (matchStart < start && start < matchEnd) start = matchEnd;
    if (matchStart < end && end < matchEnd) end = matchStart;
  }
  return [start, end] as const;
}

/**
 * Read a command stream. When output arrives and then stays quiet, return it before exit
 * and keep collecting the rest on `completion`. A sign-in prompt returns after `idleMs`,
 * other output after `quietMs`.
 */
export async function observeShellCommand(
  events: AsyncIterable<ProcessEvent>,
  options: {
    secrets: string[];
    idleMs?: number;
    quietMs?: number;
    onOutput?: (snapshot: ShellCommandSnapshot) => void;
  },
): Promise<{
  result: ShellCommandResult;
  completion?: Promise<FinishedShellCommand>;
}> {
  const idleMs = options.idleMs ?? SHELL_STREAM_IDLE_MS;
  const quietMs = options.quietMs ?? SHELL_STREAM_QUIET_MS;
  const stdout = new BoundedCommandOutput(SHELL_OUTPUT_HALF_CHARS);
  const stderr = new BoundedCommandOutput(SHELL_OUTPUT_HALF_CHARS);
  let code: number | undefined;
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolveIdle: ((reason: "idle" | "done") => void) | undefined;
  const idlePromise = new Promise<"idle" | "done">((resolve) => {
    resolveIdle = resolve;
  });

  const snapshot = (withholdPartial: boolean) =>
    redactCommandWindows(stdout, stderr, options.secrets, withholdPartial);

  const clearIdle = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
  };

  const armIdle = (waitMs: number) => {
    clearIdle();
    if (waitMs <= 0) {
      resolveIdle?.("idle");
      return;
    }
    timer = setTimeout(() => resolveIdle?.("idle"), waitMs);
  };

  const done = (async (): Promise<FinishedShellCommand> => {
    try {
      for await (const event of events) {
        if (event.type === "stdout") stdout.append(event.data);
        else if (event.type === "stderr") stderr.append(event.data);
        else if (event.type === "exit") {
          code = event.code;
          break;
        } else continue;
        try {
          options.onOutput?.(snapshot(true));
        } catch {
          // Live output is a view. A failed update must not kill the command.
        }
        const recent = {
          stdout: stdout.recent(SIGN_IN_PROMPT_SCAN_CHARS),
          stderr: stderr.recent(SIGN_IN_PROMPT_SCAN_CHARS),
        };
        if (recent.stdout || recent.stderr) {
          armIdle(showsSignInPrompt(recent) ? idleMs : quietMs);
        }
      }
    } catch (error) {
      // Providers may include command environment values in errors. Never expose the raw
      // error or its cause to runtime tool handling or a background completion observer.
      if (error instanceof SandboxCwdMissingError) {
        throw new SandboxCwdMissingError(error.workspace);
      }
      throw new Error(
        redactSecrets(error instanceof Error ? error.message : String(error), options.secrets),
      );
    } finally {
      clearIdle();
      finished = true;
      resolveIdle?.("done");
    }
    return { ...snapshot(false), code: code ?? 0 };
  })();

  const reason = await Promise.race([
    idlePromise,
    done.then(
      () => "done" as const,
      () => "done" as const,
    ),
  ]);
  if (reason === "done" || finished || code !== undefined) {
    return { result: await done };
  }
  return {
    // The process is still running, so an unfinished secret prefix stays out of the
    // tool result. The completion publishes the rest once the command exits.
    result: { ...snapshot(true), code: null, running: true },
    completion: done,
  };
}
