import type { AdapterContext } from "@rakazo/adapter-kit";
import type { RoutineWatch } from "@rakazo/contracts";
import {
  abortableDelay,
  deadlineSignal,
  isAbortError,
  isTimeoutError,
  redactSecrets,
} from "@rakazo/core";
import type { ComputerMode, PrismaClient } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { ComputerExecutionLease } from "../computers/computer-lifecycle.js";
import {
  acquireComputerExecutionLease,
  ComputerBusyError,
  EXECUTION_LEASE_MS,
  provisionComputer,
  releaseComputerExecutionLease,
  renewComputerExecutionLease,
  screenLeaseIdForRun,
} from "../computers/computer-lifecycle.js";
import { nativeShellCommandArgv } from "../computers/host/native-shell.js";
import { sandboxKindCapabilities } from "../computers/sandbox/sandbox-kind-capabilities.js";
import { resolveBotWorkspaceCwd } from "../computers/screens/computer-support.js";
import { refreshSkillCopies } from "../runs/tools/skill-install.js";
import type { shellCommandEnvironment } from "../secrets/bot-secrets.js";
import { recordVaultItemUse } from "../secrets/vault/vault-activity.js";
import type { computerWatchProfile } from "./routine-http-watch.js";
import { observeHttpReading } from "./routine-http-watch.js";
import type {
  ComputerCheck,
  RoutineWatchDeps,
  RoutineWatchTarget,
  WatchReading,
} from "./routine-watch.js";
import { requireCurrentWatch } from "./routine-watch-binding.js";
import { RoutineWatchError, RoutineWatchRetry } from "./routine-watch-errors.js";
import {
  MAX_TRACKED_ENTRIES,
  readItems,
  sha256,
  stableStringify,
} from "./routine-watch-reading.js";
import { CHECK_TIMEOUT_MS, scheduleWatchSleep } from "./routine-watch-sleep.js";

const MAX_CHECK_OUTPUT_MIB = 16;
/** Starting a stopped computer can take longer than a check; it gets its own budget. */
const PROVISION_TIMEOUT_MS = 5 * 60_000;
const MAX_DETAIL = 1_500;

export function clip(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > MAX_DETAIL ? `${trimmed.slice(0, MAX_DETAIL)}…` : trimmed;
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Lists every file under each path as "path<TAB>size<TAB>mtime". A path that
// does not exist is reported rather than read as "no files", which would make
// a deleted folder look unchanged forever.
export const FILES_SCRIPT = `root="$1"; shift
if [ -n "$root" ]; then root=$(realpath -- "$root") || exit 1; fi
status=0
for p in "$@"; do
  if [ -e "$p" ]; then
    if [ -n "$root" ]; then
      actual=$(realpath -- "$p") || exit 1
      case "$actual" in "$root"|"$root"/*) ;; *) echo "Path escapes the bot folder" >&2; exit 1 ;; esac
    fi
    find -P "$p" -type f -printf '%p\\t%s\\t%T@\\n' || status=1
  else printf 'MISSING\\t%s\\n' "$p"; fi
done
exit "$status"`;

export async function readHeldComputer(
  deps: RoutineWatchDeps,
  routine: RoutineWatchTarget,
  watch: RoutineWatch,
  scheduledAt: Date | undefined,
  attempt: ComputerCheck | undefined,
  held: {
    bot: { id: string; name: string; computer: { kind: string } };
    mode: ComputerMode;
    paths: string[];
    secrets: Set<string>;
    commandEnvironment: Awaited<ReturnType<typeof shellCommandEnvironment>> | undefined;
    ctx: AdapterContext;
    computerId: string;
    profile: ReturnType<typeof computerWatchProfile>;
    lease: ComputerExecutionLease | null;
    holdSignal: AbortSignal;
    watchRunId: string;
  },
): Promise<WatchReading> {
  const { bot, mode, paths, secrets, commandEnvironment, ctx, computerId, profile, lease } = held;
  let computer: Awaited<ReturnType<typeof provisionComputer>>;
  try {
    computer = await getLogger().withContext(
      {
        reason: "watch",
        watchKind: watch.kind,
        "routine.id": routine.id,
        watchProfile: profile,
        everyMinutes: watch.everyMinutes,
      },
      () =>
        provisionComputer(deps, computerId, {
          ...ctx,
          screenLeaseId: screenLeaseIdForRun(lease, held.watchRunId),
          signal: deadlineSignal(PROVISION_TIMEOUT_MS, held.holdSignal),
        }),
    );
  } catch (error) {
    if (error instanceof ComputerBusyError || isAbortError(error) || isTimeoutError(error)) {
      throw new RoutineWatchRetry();
    }
    throw new RoutineWatchError(`Could not start the bot's computer: ${errorText(error)}`);
  }
  if (attempt) attempt.started = computer.started === true;
  const notice =
    watch.kind === "command"
      ? await refreshSkillCopies({
          prisma: deps.prisma,
          sandbox: deps.sandbox,
          computer,
          mode,
          botId: bot.id,
          owner: routine,
          context: { ...ctx, signal: deadlineSignal(CHECK_TIMEOUT_MS, held.holdSignal) },
        })
      : undefined;
  // The check's own time budget starts once the computer is up.
  const cwd = resolveBotWorkspaceCwd(mode, bot.id, undefined);
  ctx.signal = deadlineSignal(CHECK_TIMEOUT_MS, held.holdSignal);

  const onQuiet = scheduleWatchSleep(deps.jobs, computerId, computer.started === true);
  const shellEnvironment =
    watch.kind === "command" && sandboxKindCapabilities(bot.computer.kind).nativeShell
      ? await deps.sandbox.environment?.(computer, ctx)
      : undefined;
  await requireCurrentWatch(deps.prisma, routine, scheduledAt).catch(async (error) => {
    // Nothing was dispatched, so this wake no longer needs the full command budget.
    await onQuiet?.();
    throw error;
  });
  if (attempt) attempt.dispatchedAt = Date.now();
  if (watch.kind === "command") {
    // Runs this shell command on the bot's computer every interval, in its folder,
    // without a model or per-run approval: equivalent to the bot running it itself.
    const argv = shellEnvironment
      ? nativeShellCommandArgv(watch.command ?? "", shellEnvironment)
      : ["sh", "-lc", watch.command ?? ""];
    // The computer is sent the check with its variables here, so each is a use from then on,
    // recorded once the check ends, however it ends; a check refused or stopped before this got
    // none. It has no run or chat, and the audit log never throws, so the check never fails on it.
    const result = await run(
      deps,
      computer,
      ctx,
      argv,
      cwd,
      commandEnvironment && {
        env: Object.keys(commandEnvironment.env).length > 0 ? commandEnvironment.env : undefined,
        unsetEnv: commandEnvironment.unsetEnv,
      },
    ).finally(async () => {
      for (const item of commandEnvironment?.used ?? [])
        await recordVaultItemUse({
          bot,
          spaceId: routine.spaceId,
          // The routine's owner, whose vault the check reads.
          userId: routine.userId,
          tool: "routine_watch",
          item,
        });
    });
    const revealed = [...secrets];
    if (result.code !== 0) {
      const stderr = redactSecrets(result.stderr, revealed);
      throw new RoutineWatchError(
        [
          `The check command exited with ${result.code}${stderr ? `: ${clip(stderr)}` : "."}`,
          notice,
        ]
          .filter(Boolean)
          .join(" "),
      );
    }
    // Pass the raw JSON. Parsing it here makes a `content` array look like an MCP envelope
    // on the second parse, and the watch pauses.
    const stdout = watch.track ? result.stdout : redactSecrets(result.stdout, revealed);
    const reading = watch.track
      ? readItems(stdout, watch.track, revealed)
      : { fingerprint: sha256(stdout), detail: clip(stdout) || null };
    if (profile === "literal_https_get")
      observeHttpReading(routine.id, watch, result.stdout, reading);
    return { ...reading, onQuiet, notice };
  }

  const result = await run(
    deps,
    computer,
    ctx,
    ["sh", "-c", FILES_SCRIPT, "watch", mode === "team" ? "." : "", ...paths],
    cwd,
  );
  if (result.code !== 0) {
    throw new RoutineWatchError(
      `Could not list the watched files (exit ${result.code})${result.stderr ? `: ${clip(result.stderr)}` : "."}`,
    );
  }
  const entries: Record<string, string> = {};
  const missing: string[] = [];
  for (const line of result.stdout.split("\n")) {
    if (!line) continue;
    const [first, second, third] = line.split("\t");
    // Paths went in as `./name`; report them as the bot wrote them.
    if (first === "MISSING") missing.push((second ?? "").replace(/^\.\//, ""));
    else if (first) entries[first.replace(/^\.\//, "")] = `${second}:${third}`;
  }
  if (missing.length) {
    throw new RoutineWatchError(`Nothing exists at ${missing.join(", ")}.`);
  }
  const fingerprint = sha256(stableStringify(entries));
  const count = Object.keys(entries).length;
  return count > MAX_TRACKED_ENTRIES
    ? { onQuiet, fingerprint, detail: `${count} watched files; something among them changed.` }
    : { onQuiet, fingerprint, entries, detail: null };
}

/** Hold a computer execution lease across watch provision and the check. */
export async function withWatchComputerLease<T>(
  prisma: PrismaClient,
  input: { computerId: string; botId: string; runId: string },
  work: (lease: ComputerExecutionLease | null, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  let lease: ComputerExecutionLease | null;
  try {
    lease = await acquireComputerExecutionLease(prisma, { ...input, allScopes: true });
  } catch (error) {
    if (error instanceof ComputerBusyError) throw new RoutineWatchRetry();
    throw error;
  }
  const finished = new AbortController();
  const lost = new AbortController();
  const renewing = keepWatchComputerLease(prisma, lease, finished.signal, lost);
  let outcome: { ok: true; value: T } | { ok: false; error: unknown };
  try {
    try {
      outcome = { ok: true, value: await work(lease, lost.signal) };
    } catch (error) {
      outcome = { ok: false, error };
    }
  } finally {
    finished.abort();
    await renewing;
    await bestEffort(
      "release watch computer execution lease",
      releaseComputerExecutionLease(prisma, lease),
    );
  }
  if (lost.signal.aborted) throw new RoutineWatchRetry();
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

/** Keep a watch lease alive; a lost renew aborts the in-flight check instead of rejecting. */
async function keepWatchComputerLease(
  prisma: PrismaClient,
  lease: ComputerExecutionLease | null,
  finished: AbortSignal,
  lost: AbortController,
): Promise<void> {
  if (!lease) return;
  try {
    while (!finished.aborted) {
      await abortableDelay(EXECUTION_LEASE_MS / 5, finished);
      if (finished.aborted) return;
      // A stalled database must not leave provision or the check running unleased.
      const renewed = await Promise.race([
        renewComputerExecutionLease(prisma, lease).catch(() => {
          return false;
        }),
        abortableDelay(EXECUTION_LEASE_MS / 4, finished).then(() => false),
      ]);
      if (!finished.aborted && !renewed) {
        lost.abort(new ComputerBusyError());
        return;
      }
      if (lost.signal.aborted) return;
    }
  } catch {
    lost.abort(new ComputerBusyError());
  }
}

async function run(
  deps: RoutineWatchDeps,
  computer: Awaited<ReturnType<typeof provisionComputer>>,
  ctx: AdapterContext,
  argv: string[],
  cwd: string | undefined,
  launch?: { env?: Record<string, string>; unsetEnv: string[] },
): Promise<{ stdout: string; stderr: string; code: number }> {
  let stdout = "";
  let stderr = "";
  let code = -1;
  let stdoutTruncated = false;
  let remaining = MAX_CHECK_OUTPUT_MIB * 1024 * 1024;
  try {
    for await (const event of deps.sandbox.execute(
      computer,
      {
        argv,
        cwd,
        timeoutMs: CHECK_TIMEOUT_MS,
        ...(launch?.env ? { env: launch.env } : {}),
        ...(launch ? { unsetEnv: launch.unsetEnv } : {}),
      },
      ctx,
    )) {
      if (event.type === "exit") {
        code = event.code;
        stdoutTruncated = !!event.stdoutTruncated;
      }
      if (event.type !== "stdout" && event.type !== "stderr") continue;
      // Let a command finish even on overflow. Never compare a truncated reading.
      if (remaining < 0) continue;
      remaining -= Buffer.byteLength(event.data);
      if (remaining < 0) {
        stdout = stderr = "";
        continue;
      }
      if (event.type === "stdout") stdout += event.data;
      else stderr += event.data;
    }
  } catch (error) {
    throw new RoutineWatchError(`The check could not run on the computer: ${errorText(error)}`);
  }
  if (remaining < 0) {
    throw new RoutineWatchError(
      `The check returned more than ${MAX_CHECK_OUTPUT_MIB} MiB. Narrow the watched paths or reduce the command output.`,
    );
  }
  if (code === 0 && stdoutTruncated)
    throw new RoutineWatchError(
      "The check returned incomplete output. Narrow the watched paths or reduce the command output.",
    );
  return { stdout, stderr, code };
}
