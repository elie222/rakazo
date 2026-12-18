import { randomUUID } from "node:crypto";
import { pollUntil, retry } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import type {
  CommandResult,
  CommandStartOpts,
} from "../../../computers/sandbox/remote-desktop-sandbox.js";
import {
  isSandboxGoneError,
  pauseAfterUnsafeCommand,
} from "../../../computers/sandbox/sandbox-errors.js";
import { shellQuote } from "../../../computers/screens/computer-support.js";
import type { PcplaceApi } from "./pcplace-api.js";
import { isPcplaceRefusal as isRefusal } from "./pcplace-api.js";

const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;
/** How long one exec waits on the PC for a job to end before it answers that it still runs. */
const WAIT_SECONDS = 50;
/** The start's own wait, which the caller's signal cannot cut short, when the caller can abort. */
const ABORTABLE_FIRST_WAIT_SECONDS = 5;
/** One exec's own budget beyond its wait. */
const WAIT_GRACE_SECONDS = 15;
/** After its deadline a job gets this long to end, as `timeout -k` kills it 5 s later. */
const DEADLINE_GRACE_MS = 30_000;
/**
 * The exec endpoint returns at most 1 MiB of each stream, so a job keeps no more on disk. Errors
 * keep a little less, leaving room in the reply for a note on what was cut.
 */
const MAX_STDOUT_BYTES = 1024 * 1024;
const MAX_STDERR_BYTES = MAX_STDOUT_BYTES - 4 * 1024;
/** How long a collected result stays, so a wait whose reply was lost can read it again. */
const KEEP_COLLECTED_MINUTES = 10;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const JOB_ROOT = "/tmp/rakazo-job-";
/** Exit statuses only the wrapper gives, each with its job's own line on stderr. */
const STILL_RUNNING = 75;
const MISSING = 76;
/** The job script's environment and directory come before this line, its command after it. */
export const PCPLACE_COMMAND_MARK = "# rakazo command";

const ABORTED: CommandResult = { exitCode: 130, stdout: "", stderr: "command aborted\n" };

/**
 * Runs `command` as a job on the PC: started in its own session from a script read on stdin, so
 * its environment never shows in a process list, then waited for in exec calls of under a
 * minute each. The exec endpoint answers only when a command ends, and a fetch gives up after
 * 300 s, so a longer command could not run in one call; a job also outlives a dropped call, and
 * can be killed when the caller aborts.
 */
export async function runPcplaceCommand(
  api: PcplaceApi,
  name: string,
  command: string,
  options: CommandStartOpts,
  pause: () => Promise<void>,
): Promise<CommandResult> {
  const { timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS, signal } = options;
  // Nothing was started, so there is no remote process to stop.
  if (signal?.aborted) return ABORTED;
  const script = jobScript(command, options);
  const job = randomUUID();
  const seconds = Math.max(1, Math.ceil(timeoutMs / 1_000));
  const startedAt = Date.now();
  const firstWait = signal ? ABORTABLE_FIRST_WAIT_SECONDS : WAIT_SECONDS;
  let first: JobReply;
  try {
    // The caller's signal is not passed: aborting the start can leave a job and no handle.
    first = jobReply(
      job,
      await api.exec(name, {
        command: `${startJob(job, seconds)}\n${waitJob(job, firstWait)}`,
        stdin: script,
        timeoutSeconds: firstWait + WAIT_GRACE_SECONDS,
      }),
    );
  } catch (error) {
    // A refusal ran nothing; a lost reply may have started the job, so look for it.
    if (isRefusal(error)) throw error;
    const probe = await bestEffort(
      "look for a PC Place job after a failed start",
      wait(api, name, job, 0),
    );
    if (probe?.missing) throw error;
    if (!probe) {
      // It may be running with nobody to collect it.
      await confirmJobStopped(api, name, job, pause);
      throw error;
    }
    first = probe;
  }
  if (first.missing) throw new Error("PC Place command did not start");
  if (first.result) return finished(first.result, timeoutMs, startedAt);
  let reply: JobReply | "timed out";
  try {
    reply = await pollUntil(
      async () => {
        const next = await retry(() => wait(api, name, job, WAIT_SECONDS, signal), {
          attempts: 4,
          retryable: (error) => !isRefusal(error) && !signal?.aborted,
          signal,
        });
        return next.running ? undefined : next;
      },
      {
        intervalMs: 0,
        timeoutMs: timeoutMs + DEADLINE_GRACE_MS,
        signal,
        onTimeout: () => "timed out" as const,
      },
    );
  } catch (error) {
    // A deleted computer runs nothing; otherwise the job may still run with nobody waiting.
    if (!signal?.aborted && isSandboxGoneError(error)) throw error;
    await confirmJobStopped(api, name, job, pause);
    if (signal?.aborted) return ABORTED;
    throw error;
  }
  if (reply === "timed out") {
    await confirmJobStopped(api, name, job, pause);
    return timedOut(timeoutMs);
  }
  if (reply.missing) throw new Error("PC Place lost the command's result");
  return finished(reply.result!, timeoutMs, startedAt);
}

interface JobReply {
  running?: true;
  missing?: true;
  result?: CommandResult;
}

function jobReply(job: string, reply: Awaited<ReturnType<PcplaceApi["exec"]>>): JobReply {
  if (reply.exitCode === STILL_RUNNING && reply.stderr === `rakazo job running ${job}\n`)
    return { running: true };
  if (reply.exitCode === MISSING && reply.stderr === `rakazo job missing ${job}\n`)
    return { missing: true };
  return { result: { exitCode: reply.exitCode, stdout: reply.stdout, stderr: reply.stderr } };
}

async function wait(
  api: PcplaceApi,
  name: string,
  job: string,
  seconds: number,
  signal?: AbortSignal,
): Promise<JobReply> {
  return jobReply(
    job,
    await api.exec(name, {
      command: waitJob(job, seconds),
      timeoutSeconds: seconds + WAIT_GRACE_SECONDS,
      signal,
    }),
  );
}

/** `timeout` ends a job past its deadline with 124, or 137 once it has to kill it. */
function finished(result: CommandResult, timeoutMs: number, startedAt: number): CommandResult {
  if ((result.exitCode === 124 || result.exitCode === 137) && Date.now() - startedAt >= timeoutMs)
    return { ...timedOut(timeoutMs), stdout: result.stdout };
  return result;
}

function timedOut(timeoutMs: number): CommandResult {
  const message = `command timed out after ${timeoutMs} ms\n`;
  return { exitCode: 124, stdout: "", stderr: message, error: message };
}

/** The job's script: its environment, its directory, then the command itself. */
function jobScript(command: string, { cwd, envs }: CommandStartOpts): string {
  const lines = Object.entries(envs ?? {}).map(([key, value]) => {
    if (!ENV_NAME.test(key)) throw new Error(`Invalid environment variable name: ${key}`);
    return `export ${key}=${shellQuote(value)}`;
  });
  if (cwd) lines.push(`cd -- ${shellQuote(cwd)} || exit 1`);
  return [...lines, PCPLACE_COMMAND_MARK, command].join("\n");
}

const jobDir = (job: string) => shellQuote(`${JOB_ROOT}${job}`);

/**
 * Runs the job's script in a session of its own, whose id it records so a kill reaches every
 * process it started. Each stream goes through a FIFO to a reader that keeps its first part and
 * discards the rest, so output cannot fill the disk; the status is written once the command
 * ends, even when a program it left running still holds a stream.
 */
const JOB_RUNNER = [
  'd="$1"; echo $$ > "$d/pid"',
  'mkfifo -- "$d/out.pipe" "$d/err.pipe"',
  // head reads one byte past the cap to tell a cut stream from one that fits.
  'keep() { head -c $(($2 + 1)) > "$d/$1"; if [ "$(stat -c %s -- "$d/$1")" -gt "$2" ]; then truncate -s "$2" -- "$d/$1"; : > "$d/$1.cut"; cat > /dev/null; fi; }',
  `keep out ${MAX_STDOUT_BYTES} < "$d/out.pipe" & o=$!`,
  `keep err ${MAX_STDERR_BYTES} < "$d/err.pipe" & e=$!`,
  'timeout -k 5 "$2" bash "$d/run.sh" < /dev/null > "$d/out.pipe" 2> "$d/err.pipe"; s=$?',
  "i=0",
  'while { kill -0 "$o" || kill -0 "$e"; } 2> /dev/null && [ "$i" -lt 10 ]; do sleep 0.1; i=$((i + 1)); done',
  'echo "$s" > "$d/status.part"; mv -- "$d/status.part" "$d/status"',
].join("\n");

/**
 * Saves the script from stdin and starts the job. Results collected a while ago, and jobs a lost
 * caller never collected, are removed first.
 */
function startJob(job: string, seconds: number): string {
  return [
    `d=${jobDir(job)}`,
    `find /tmp -maxdepth 2 -path '/tmp/rakazo-job-*/collected' -mmin +${KEEP_COLLECTED_MINUTES} -printf '%h\\0' 2>/dev/null | xargs -0 -r rm -rf --`,
    `find /tmp -maxdepth 1 -name 'rakazo-job-*' -mmin +1440 -exec rm -rf -- {} + 2>/dev/null`,
    `(umask 077 && mkdir -- "$d" && cat > "$d/run.sh") || exit 1`,
    `setsid bash -c ${shellQuote(JOB_RUNNER)} rakazo "$d" ${seconds} < /dev/null > /dev/null 2>&1 &`,
  ].join("\n");
}

/**
 * Waits up to `seconds` for the job, then prints its output and exits with its status. The result
 * stays for a while after, so a wait whose reply was lost gets it again.
 */
function waitJob(job: string, seconds: number): string {
  return [
    `d=${jobDir(job)}`,
    "i=0",
    `while [ -d "$d" ] && [ ! -e "$d/status" ] && [ "$i" -lt ${seconds * 10} ]; do sleep 0.1; i=$((i + 1)); done`,
    `[ -d "$d" ] || { echo 'rakazo job missing ${job}' >&2; exit ${MISSING}; }`,
    `[ -e "$d/status" ] || { echo 'rakazo job running ${job}' >&2; exit ${STILL_RUNNING}; }`,
    `: > "$d/collected"`,
    `cat -- "$d/out"`,
    `[ ! -e "$d/out.cut" ] || echo 'rakazo: output cut at ${MAX_STDOUT_BYTES} bytes' >&2`,
    `[ ! -e "$d/err.cut" ] || echo 'rakazo: errors cut at ${MAX_STDERR_BYTES} bytes' >&2`,
    `cat -- "$d/err" >&2`,
    `exit "$(cat -- "$d/status")"`,
  ].join("\n");
}

/** Ends every process of the job's session, and succeeds only once none is left. */
function killJob(job: string): string {
  return [
    `d=${jobDir(job)}`,
    // Not yet written: the job is starting, so the kill is tried again.
    `[ -e "$d/pid" ] || { [ -d "$d" ] && [ ! -e "$d/status" ] && exit 1; exit 0; }`,
    `p=$(cat -- "$d/pid")`,
    `sudo -n pkill -TERM -s "$p" 2>/dev/null || pkill -TERM -s "$p"`,
    "i=0",
    `while pgrep -s "$p" > /dev/null && [ "$i" -lt 50 ]; do sleep 0.1; i=$((i + 1)); done`,
    `sudo -n pkill -KILL -s "$p" 2>/dev/null || pkill -KILL -s "$p"`,
    "sleep 0.2",
    `! pgrep -s "$p" > /dev/null || exit 1`,
    `rm -rf -- "$d"`,
  ].join("\n");
}

/** Retries a kill that fails, then pauses the computer so the command cannot go on unseen. */
async function confirmJobStopped(
  api: PcplaceApi,
  name: string,
  job: string,
  pause: () => Promise<void>,
): Promise<void> {
  try {
    await retry(
      async () => {
        const result = await api.exec(name, { command: killJob(job), timeoutSeconds: 30 });
        if (result.exitCode !== 0) throw new Error("PC Place job is still running");
      },
      { attempts: 3, delayMs: [250, 1_000], retryable: (error) => !isSandboxGoneError(error) },
    );
  } catch (error) {
    // A deleted computer runs nothing.
    if (isSandboxGoneError(error)) return;
    await pauseAfterUnsafeCommand("PC Place", pause, error);
  }
}
