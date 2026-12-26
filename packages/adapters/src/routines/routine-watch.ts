import { posix } from "node:path";
import type {
  AdapterContext,
  AgentHomeStore,
  ConnectorProvider,
  ConnectorTool,
  JobPublisher,
  PaymentWalletProvider,
  SandboxProvider,
  SecretStore,
} from "@rakazo/adapter-kit";
import { routineJobKey, routineWakeupJob } from "@rakazo/adapter-kit";
import type {
  RoutineWatch,
  RoutineWatchState,
  StoredRoutineWatchState,
  WatchBinding,
} from "@rakazo/contracts";
import {
  ROUTINE_WATCH_MIN_MINUTES,
  RoutineWatchSchema,
  RoutineWatchStateSchema,
} from "@rakazo/contracts";
import type { ActionApprovalRule } from "@rakazo/core";
import {
  abortableDelay,
  anySignal,
  connectorKindFromToolName,
  connectorToolApprovalIdentity,
  isAbortError,
  isTimeoutError,
  redactSecrets,
  watchToolRefusal,
} from "@rakazo/core";
import type { ComputerMode, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  appendEventInTransaction,
  createThreadMessageInTransaction,
  isPrivateBot,
  JsonColumnMismatchError,
  listApprovalRules,
  PRIVATE_CHAT_COMPUTER_OFF,
  parseComputerMode,
  reportJsonColumnOnce,
} from "@rakazo/db";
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
import { privateChatComputer } from "../computers/member-computers.js";
import { sandboxKindCapabilities } from "../computers/sandbox/sandbox-kind-capabilities.js";
import {
  resolveBotWorkspaceCwd,
  teamBotWorkspaceDirectory,
} from "../computers/screens/computer-support.js";
import { connectedContextFor } from "../integrations/connection-context.js";
import { loadPurchaseRedactions } from "../payments/purchase-service.js";
import {
  loadLoginPasswordRedactions,
  shellCommandEnvironment,
  VaultKeyUnavailableError,
} from "../secrets/bot-secrets.js";
import { recordVaultItemUse } from "../secrets/vault/vault-activity.js";
import type { SafeWebFetchOptions } from "../web/web-ssrf.js";
import { endWatchPastItsEnd } from "./routine-end.js";
import { computerWatchProfile, observeHttpReading, readHttp } from "./routine-http-watch.js";
import type { RoutineMcpEventBatch, RoutineMcpEvents } from "./routine-mcp-watch.js";
import { checkRoutineMcpWatch, storedRoutineWatchState } from "./routine-mcp-watch.js";
import { checkRestockPage, compareRestockObservation } from "./routine-restock-watch.js";
import { storedRoutineFilter } from "./routine-triggers.js";
import {
  ROUTINE_WATCH_NOTE_START,
  routineMcpEventNote,
  routineRestockNote,
  routineWatchNote,
} from "./routine-watch.prompt.js";
import { resolveWatchArgs } from "./routine-watch-args.js";
import {
  blockedMcpWatch,
  pinWatchRoute,
  requireCurrentWatch,
  StaleWatch,
  TRANSFERRED_WATCH_ERROR,
  transferredToolWatch,
  watchBinding,
  watchRouteKey,
} from "./routine-watch-binding.js";
import {
  RoutineWatchError,
  RoutineWatchRetry,
  RoutineWatchToolFailure,
} from "./routine-watch-errors.js";
import type { Reading } from "./routine-watch-reading.js";
import {
  compareReading,
  MAX_TRACKED_ENTRIES,
  readItems,
  sha256,
  stableStringify,
  toolResultText,
} from "./routine-watch-reading.js";
import { CHECK_TIMEOUT_MS, scheduleWatchSleep } from "./routine-watch-sleep.js";

export {
  RoutineWatchError,
  RoutineWatchRetry,
  RoutineWatchToolFailure,
} from "./routine-watch-errors.js";
export {
  compareReading,
  describeEntryChanges,
  readItems,
  stableStringify,
  toolResultText,
} from "./routine-watch-reading.js";

/**
 * The checker behind a routine's "when something changes" trigger. It never
 * calls a model: it fingerprints the watched thing and compares the result
 * with the last one, so a routine only spends a run when there is news.
 */

/** Virtual root for validating watch paths; providers resolve the actual workspace. */
const WORKSPACE = "/home/rakazo";

const MAX_CHECK_OUTPUT_MIB = 16;
/** Starting a stopped computer can take longer than a check; it gets its own budget. */
const PROVISION_TIMEOUT_MS = 5 * 60_000;
/** A busy or still-booting computer is tried again this soon, not counted as a failure. */
const RETRY_AFTER_MS = 60_000;
const MAX_DETAIL = 1_500;

export type RoutineWatchDeps = {
  prisma: PrismaClient;
  sandbox: SandboxProvider;
  home: AgentHomeStore;
  jobs: JobPublisher;
  events: ThreadEvents;
  dataDir?: string;
  connector?: ConnectorProvider;
  mcpEvents?: RoutineMcpEvents;
  /** The shell tool's desktop-protection guard: why a command is refused on a graphical computer. */
  commandRefusal?: (command: string) => string | undefined;
  /** Decrypts Vault credentials. Absent, a command watch runs without them. */
  secretStore?: SecretStore;
  paymentWallet?: PaymentWalletProvider | null;
  /** HTTP transport and DNS boundary; destination checks and limits always stay enabled. */
  http?: Pick<SafeWebFetchOptions, "fetch" | "resolveHostname">;
};

export type RoutineWatchTarget = {
  id: string;
  spaceId: string;
  userId: string;
  botId: string;
  timezone?: string | null;
  watch: unknown;
  watchState: unknown;
  /** Its conditions by trigger; the watch's narrows which changes start it. */
  eventFilters?: unknown;
  /** Set when it was made in a member's private chat, whose checks use that member's computer. */
  memberUserId?: string | null;
};

export type RoutineWatchOutcome = {
  state: StoredRoutineWatchState;
  /** True when the routine should run now. */
  changed: boolean;
  batch?: RoutineMcpEventBatch;
  delayMs?: number;
};

export function parseRoutineWatch(value: unknown): RoutineWatch | null {
  if (value == null) return null;
  const parsed = RoutineWatchSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function parseRoutineWatchState(value: unknown): RoutineWatchState | null {
  if (value == null) return null;
  const parsed = RoutineWatchStateSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** A new or re-armed watch takes its first reading a moment from now. */
export function firstWatchCheck(): Date {
  return new Date(Date.now() + 2_000);
}

/** A watch with a new check interval, held to the same bounds as the routine's settings. */
export function watchWithInterval(
  watch: RoutineWatch | null,
  everyMinutes: unknown,
): { watch: RoutineWatch } | { error: string } {
  if (!watch) return { error: "everyMinutes is only for a routine that watches for changes." };
  const parsed = RoutineWatchSchema.safeParse({ ...watch, everyMinutes });
  if (!parsed.success) {
    return {
      error: `everyMinutes must be a whole number from ${ROUTINE_WATCH_MIN_MINUTES} to 1440.`,
    };
  }
  return { watch: parsed.data };
}

export function nextRoutineWatchAt(watch: Pick<RoutineWatch, "everyMinutes">, from: Date): Date {
  return new Date(from.getTime() + watch.everyMinutes * 60_000);
}

/** What a watch looks at, in a few words, for messages and the routine list. */
export function describeRoutineWatch(watch: RoutineWatch): string {
  if (watch.kind === "mcp") return "MCP event";
  if (watch.kind === "files") return (watch.paths ?? []).join(", ");
  if (watch.kind === "command") return `\`${watch.command ?? ""}\``;
  // A status URL can contain an access token, so do not copy it into messages.
  if (watch.kind === "http") return "HTTPS endpoint";
  if (watch.kind === "restock")
    return watch.variant ? `product restock (${watch.variant})` : "product restock";
  return watch.tool ?? "";
}

type ComputerCheck = {
  watchProfile?: ReturnType<typeof computerWatchProfile>;
  started?: boolean;
  dispatchedAt?: number;
};

export async function checkRoutineWatch(
  deps: RoutineWatchDeps,
  routine: RoutineWatchTarget,
  now: Date = new Date(),
  scheduledAt?: Date,
  attempt?: ComputerCheck,
): Promise<RoutineWatchOutcome> {
  const watch = parseRoutineWatch(routine.watch);
  if (!watch) throw new RoutineWatchError("The change trigger's settings are not valid.");
  const filter = watchFilter(routine);
  if (watch.kind === "mcp")
    return checkRoutineMcpWatch(deps.mcpEvents, routine, watch.mcpEvent, now, filter);
  const previous = parseRoutineWatchState(routine.watchState);
  if (watch.kind === "restock")
    return compareRestockObservation(
      previous,
      await checkRestockPage(deps.http, watch, routine.id),
      now,
    );
  const reading: WatchReading & WatchBinding =
    watch.kind === "http"
      ? await readHttp(deps, watch, routine.id)
      : watch.kind === "tool"
        ? await readTool(deps, routine, watch, now, scheduledAt)
        : await readComputer(deps, routine, watch, scheduledAt, attempt);
  const outcome: RoutineWatchOutcome = compareReading(previous, reading, now, filter);
  if (!outcome.changed) await reading.onQuiet?.();
  if (reading.routeKey) outcome.state.routeKey = reading.routeKey;
  if (reading.installId) outcome.state.installId = reading.installId;
  return outcome;
}

/** The watch's condition; one that cannot be read pauses the routine rather than being skipped. */
function watchFilter(routine: RoutineWatchTarget) {
  try {
    return storedRoutineFilter(routine, "watch");
  } catch (error) {
    if (!(error instanceof JsonColumnMismatchError)) throw error;
    throw new RoutineWatchError("The routine's conditions cannot be read.");
  }
}

function clip(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > MAX_DETAIL ? `${trimmed.slice(0, MAX_DETAIL)}…` : trimmed;
}

function context(routine: RoutineWatchTarget): AdapterContext {
  const operationId = `watch:${routine.id}:${Date.now()}`;
  return {
    operationId,
    traceId: operationId,
    spaceId: routine.spaceId,
    userId: routine.userId,
    botId: routine.botId,
    signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
  };
}

async function toolContext(
  prisma: PrismaClient,
  routine: RoutineWatchTarget,
): Promise<AdapterContext> {
  return { ...context(routine), ...(await connectedContextFor(prisma, routine)) };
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

/** Team file checks stay in this bot's folder, including absolute paths. */
export function resolveWatchPath(mode: ComputerMode, botId: string, path: string): string {
  const folder = watchFolder(mode, botId);
  const resolved = posix.resolve(folder, path);
  if (mode === "team" && resolved !== folder && !resolved.startsWith(`${folder}/`)) {
    throw new RoutineWatchError("The watched path must stay inside the bot's folder.");
  }
  return resolved;
}

/** Where a bot's relative paths and commands start. */
export function watchFolder(mode: ComputerMode, botId: string): string {
  return mode === "team" ? `${WORKSPACE}/${teamBotWorkspaceDirectory(botId)}` : WORKSPACE;
}

type WatchReading = Reading & { onQuiet?: () => Promise<void> };

async function readComputer(
  deps: RoutineWatchDeps,
  routine: RoutineWatchTarget,
  watch: RoutineWatch,
  scheduledAt?: Date,
  attempt?: ComputerCheck,
): Promise<WatchReading> {
  const linked = await deps.prisma.bot.findUnique({
    where: { id: routine.botId },
    include: { computer: true },
  });
  const bot =
    linked && routine.memberUserId && isPrivateBot(linked)
      ? {
          ...linked,
          computer: await privateChatComputer(deps.prisma, linked, routine.memberUserId),
        }
      : linked;
  if (!bot?.computer) throw new RoutineWatchError("This bot has no computer to check.");
  const watchBot = { ...bot, computer: bot.computer };
  const mode = parseComputerMode(bot.computer.scope);
  if (watch.kind === "command") {
    // The guard reads bash, so it protects the Linux desktop and never a native shell.
    const guarded =
      !sandboxKindCapabilities(bot.computer.kind).nativeShell &&
      deps.sandbox.describe().capabilities.graphical;
    const refusal = guarded ? deps.commandRefusal?.(watch.command ?? "") : undefined;
    if (refusal) {
      throw new RoutineWatchError(
        `The check command is refused by the desktop-protection guard: ${refusal}.`,
      );
    }
  }
  // The bot may have moved to a team computer since the watch was created.
  const botFolder = watchFolder(mode, bot.id);
  const paths = (watch.kind === "files" ? (watch.paths ?? []) : []).map((path) => {
    const resolved = resolveWatchPath(mode, bot.id, path);
    const relative = posix.relative(botFolder, resolved);
    // Inside the workspace, pass the path relative to the provider's working
    // directory so a desktop computer resolves it under its own home.
    const outside = relative === ".." || relative.startsWith("../");
    if (mode !== "team" && (outside || posix.isAbsolute(relative))) return resolved;
    // `./` keeps a name such as `-reports` from being read as a `find` option.
    return !relative ? "." : outside ? relative : `./${relative}`;
  });
  // Loaded before the computer wakes, so a key manager outage defers the check without waking it.
  const secrets = new Set<string>();
  const secretStore = watch.kind === "command" ? deps.secretStore : undefined;
  const [commandEnvironment, loginRedactions, purchaseRedactions] = secretStore
    ? await Promise.all([
        shellCommandEnvironment({
          prisma: deps.prisma,
          secretStore,
          scope: { spaceId: routine.spaceId, userId: routine.userId, botId: bot.id },
          registerRedactions: (values) => {
            for (const value of values) secrets.add(value);
          },
        }),
        loadLoginPasswordRedactions(deps.prisma, secretStore, routine),
        deps.paymentWallet
          ? loadPurchaseRedactions({ prisma: deps.prisma, secretStore }, routine)
          : [],
      ])
    : [undefined, [], []];
  for (const value of [...loginRedactions, ...purchaseRedactions]) secrets.add(value);
  const ctx = context(routine);
  const computerId = bot.computer.id;
  const profile = computerWatchProfile(
    watch,
    sandboxKindCapabilities(bot.computer.kind).nativeShell,
    Boolean(commandEnvironment?.used.length),
  );
  if (attempt) attempt.watchProfile = profile;
  // Credential lookup and startup can both outlive a schedule or command edit.
  await requireCurrentWatch(deps.prisma, routine, scheduledAt);
  const watchRunId = `watch:${routine.id}`;
  return withWatchComputerLease(
    deps.prisma,
    { computerId, botId: bot.id, runId: watchRunId },
    (lease, holdSignal) =>
      readHeldComputer(deps, routine, watch, scheduledAt, attempt, {
        bot: watchBot,
        mode,
        paths,
        secrets,
        commandEnvironment,
        ctx,
        computerId,
        profile,
        lease,
        holdSignal,
        watchRunId,
      }),
  );
}

async function readHeldComputer(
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
          signal: anySignal([AbortSignal.timeout(PROVISION_TIMEOUT_MS), held.holdSignal]),
        }),
    );
  } catch (error) {
    if (error instanceof ComputerBusyError || isAbortError(error) || isTimeoutError(error)) {
      throw new RoutineWatchRetry();
    }
    throw new RoutineWatchError(`Could not start the bot's computer: ${errorText(error)}`);
  }
  if (attempt) attempt.started = computer.started === true;
  // The check's own time budget starts once the computer is up.
  const cwd = resolveBotWorkspaceCwd(mode, bot.id, undefined);
  ctx.signal = anySignal([AbortSignal.timeout(CHECK_TIMEOUT_MS), held.holdSignal]);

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
        `The check command exited with ${result.code}${stderr ? `: ${clip(stderr)}` : "."}`,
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
    return { ...reading, onQuiet };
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
async function withWatchComputerLease<T>(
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
        renewComputerExecutionLease(prisma, lease).catch(() => false),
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

async function readTool(
  deps: RoutineWatchDeps,
  routine: RoutineWatchTarget,
  watch: RoutineWatch,
  now: Date,
  scheduledAt?: Date,
): Promise<Reading & WatchBinding> {
  if (transferredToolWatch(routine.watch)) throw new RoutineWatchError(TRANSFERRED_WATCH_ERROR);
  const connector = deps.connector;
  if (!connector) throw new RoutineWatchError("No integrations are available to check.");
  const ctx = await toolContext(deps.prisma, routine);
  const toolName = watch.tool ?? "";
  const { installId: previousId, installName, routeKey } = watchBinding(routine);
  if (routeKey) ctx.pinnedWatch = true;
  const action = installName ?? toolName;
  const { installedWatchName } = await import("../integrations/installed-api-tools.js");
  const lookupName = routeKey
    ? toolName
    : await installedWatchName(deps.prisma, routine, action, previousId);
  if (lookupName === null) throw new RoutineWatchRetry();
  let tools: Awaited<ReturnType<ConnectorProvider["discoverTools"]>>;
  try {
    tools = await connector.discoverTools(ctx);
  } catch (error) {
    if (await blockedMcpWatch(deps.prisma, routine, toolName)) throw new RoutineWatchRetry();
    throw new RoutineWatchToolFailure(
      `Could not list the integration's tools: ${errorText(error)}`,
    );
  }
  // Discovery waits on every provider; the tool call gets its own full budget.
  ctx.signal = AbortSignal.timeout(CHECK_TIMEOUT_MS);
  const args = resolveWatchArgs(watch.args ?? {}, now, routine.timezone);
  const tool = routeKey
    ? tools.find((item) => watchRouteKey(item.route) === routeKey)
    : tools.find((candidate) =>
        previousId
          ? candidate.route?.connectorId === "installed" &&
            candidate.route.resourceId === previousId &&
            ((!installName && candidate.name === toolName) ||
              [action, lookupName].includes(candidate.providerName ?? candidate.name))
          : candidate.name === toolName,
      );
  const call = { tool: tool?.name ?? lookupName, args, executionId: ctx.operationId };
  let resolved: Awaited<ReturnType<NonNullable<ConnectorProvider["resolveCall"]>>>;
  try {
    resolved = tool
      ? { call: { ...call, route: tool.route }, tool }
      : await connector.resolveCall?.(call, ctx);
  } catch (error) {
    if (await blockedMcpWatch(deps.prisma, routine, toolName)) throw new RoutineWatchRetry();
    getLogger().warn("routine watch tool lookup failed", {
      "routine.id": routine.id,
      reason: error instanceof Error ? error.name : "unknown",
    });
    throw new RoutineWatchToolFailure("Could not look up the integration's tool.");
  }
  const currentKey = watchRouteKey(resolved?.call.route);
  if (
    (!routeKey || currentKey !== routeKey) &&
    (await blockedMcpWatch(deps.prisma, routine, toolName))
  )
    throw new RoutineWatchRetry();
  // An integration that could not list its tools leaves them out, so a missing tool can pass.
  if (!resolved) {
    throw new RoutineWatchToolFailure(`No connected integration has a tool named ${toolName}.`);
  }
  const installId =
    resolved.call.route?.connectorId === "installed" ? resolved.call.route.resourceId : undefined;
  if ((previousId && previousId !== installId) || (routeKey && currentKey !== routeKey))
    throw new RoutineWatchToolFailure("The original integration is no longer available.");
  const approval = connectorToolApprovalIdentity(
    resolved.tool.name,
    resolved.tool.route,
    resolved.tool.name !== toolName ? toolName : resolved.tool.previousName,
  );
  const refusal = watchToolRefusal({
    toolName: approval.name,
    toolAliases: approval.aliases,
    connectorKind: connectorKindFromToolName(
      approval.name,
      ctx.connectedConnections?.map((row) => row.externalId),
    ),
    readOnly: declaredRead(resolved.tool),
    vettedRead: !resolved.tool.batch && resolved.tool.readOnlyVetted === true,
    rules: (await listApprovalRules(deps.prisma, {
      userId: routine.userId,
      spaceId: routine.spaceId,
    })) as ActionApprovalRule[],
  });
  if (refusal) throw new RoutineWatchError(refusal);
  if (scheduledAt && !previousId && !routeKey && (installId || currentKey)) {
    await pinWatchRoute(
      deps.prisma,
      routine,
      scheduledAt,
      installId ? { installId, installName: resolved.tool.providerName } : { routeKey: currentKey },
    );
  }
  let data: unknown;
  let failure: string | null = null;
  try {
    for await (const event of connector.execute(resolved.call, ctx)) {
      if (event.type === "result") data = event.data;
      else if (event.type === "error") failure = event.message;
    }
  } catch (error) {
    failure = errorText(error);
  }
  if (data && typeof data === "object") {
    const result = data as { isError?: boolean; error?: unknown };
    if (result.isError === true || result.error != null)
      failure = toolResultText(result.error ?? data);
  }
  if (failure) throw new RoutineWatchToolFailure(`${toolName} failed: ${clip(failure)}`);
  // Strip Composio's per-call log references before tracking or fingerprinting; only the note the
  // bot reads is unwrapped.
  const compared = resolved.call.route?.connectorId === "composio" ? withoutCallLogs(data) : data;
  const reading = watch.track
    ? readItems(compared, watch.track)
    : {
        fingerprint: sha256(stableStringify(compared ?? null)),
        detail: clip(toolResultText(data)),
      };
  return { ...reading, installId, routeKey: currentKey };
}

function withoutCallLogs(data: unknown): unknown {
  if (!data || typeof data !== "object" || Array.isArray(data)) return data;
  const { logId: _logId, logIds: _logIds, ...rest } = data as Record<string, unknown>;
  return rest;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export type RoutineWatchTickDeps = RoutineWatchDeps & {
  jobs: JobPublisher;
};

type TickRoutine = RoutineWatchTarget & {
  name: string;
  threadId?: string | null;
  endsAt?: Date | null;
};

export type RoutineWatchTick =
  | { run: false }
  | { run: true; state: StoredRoutineWatchState; nextRunAt: Date; note: string };

/**
 * The owner's part of a routine run's task prompt, as saved when it fired: the routine's
 * instructions without the change note, whose detail comes from what the watch read.
 */
export function routineTaskInstructions(taskPrompt: string): string {
  const note = taskPrompt.indexOf(ROUTINE_WATCH_NOTE_START);
  return note === -1 ? taskPrompt : taskPrompt.slice(0, note);
}

/** Schedule another check or pause and notify the owner unless the routine should run now. */
export async function tickRoutineWatch(
  deps: RoutineWatchTickDeps,
  routine: TickRoutine,
  target: { threadId: string; botId: string; sharedComputerOff?: boolean },
  scheduledAt: Date,
): Promise<RoutineWatchTick> {
  const watch = parseRoutineWatch(routine.watch);
  const previous = parseRoutineWatchState(routine.watchState);
  const now = new Date();
  const attempt: ComputerCheck = {};
  // Measure the scheduled read separately from claiming or delivering any resulting run.
  function recordCheck(result: string) {
    if (!watch) return;
    const start = now.getTime();
    getLogger().info("routine.watch_check", {
      watchKind: watch.kind,
      watchProfile: attempt.watchProfile,
      started: attempt.started,
      scheduleLagMs: Math.max(0, start - scheduledAt.getTime()),
      dispatchMs: attempt.dispatchedAt === undefined ? undefined : attempt.dispatchedAt - start,
      durationMs: Date.now() - start,
      result,
    });
  }
  let outcome: RoutineWatchOutcome;
  try {
    if (!watch) throw new RoutineWatchError("The change trigger's settings are not valid.");
    if (target.sharedComputerOff && (watch.kind === "files" || watch.kind === "command"))
      throw new RoutineWatchError(PRIVATE_CHAT_COMPUTER_OFF);
    outcome = await checkRoutineWatch(deps, routine, now, scheduledAt, attempt);
    recordCheck(outcome.state.outcome);
  } catch (error) {
    const oneMoreCheck = error instanceof RoutineWatchToolFailure && previous?.retrying !== true;
    const shouldRetry =
      oneMoreCheck ||
      error instanceof RoutineWatchRetry ||
      error instanceof VaultKeyUnavailableError;
    recordCheck(error instanceof StaleWatch ? "stale" : shouldRetry ? "deferred" : "failed");
    if (error instanceof StaleWatch) return { run: false };
    const corruptState =
      (watch?.kind === "mcp" || watch?.kind === "tool") && error instanceof JsonColumnMismatchError;
    if (
      watch?.kind === "mcp" &&
      !(error instanceof RoutineWatchError) &&
      !(error instanceof RoutineWatchRetry) &&
      !corruptState
    )
      throw error;
    if (corruptState) reportJsonColumnOnce("Routine watch state is invalid", error.row);
    const mcp =
      watch?.kind === "mcp" && !corruptState ? storedRoutineWatchState(routine)?.mcp : undefined;
    const toolState =
      watch?.kind === "tool" && !corruptState ? storedRoutineWatchState(routine) : undefined;
    // Defer a key outage instead of pausing the routine.
    if (shouldRetry) {
      if (error instanceof VaultKeyUnavailableError)
        getLogger().warn("routine.watch_deferred", { "routine.id": routine.id, error });
      // These wait a full interval and record the failure, so the next check can tell.
      const remoteCheck =
        watch?.kind === "http" || watch?.kind === "mcp" || watch?.kind === "restock";
      const recorded = watch && (remoteCheck || oneMoreCheck);
      const retryAt =
        recorded || watch?.kind === "tool"
          ? nextRoutineWatchAt(watch, now)
          : new Date(now.getTime() + RETRY_AFTER_MS);
      const deferred = await deps.prisma.routine.updateMany({
        where: { id: routine.id, userId: routine.userId, active: true, nextRunAt: scheduledAt },
        data: {
          nextRunAt: retryAt,
          ...(recorded
            ? {
                watchState: {
                  checkedAt: now.toISOString(),
                  outcome: "failed",
                  retrying: true,
                  fingerprint: previous?.fingerprint ?? null,
                  ...(mcp ? { mcp } : {}),
                  ...(toolState?.installId ? { installId: toolState.installId } : {}),
                  ...(toolState?.routeKey ? { routeKey: toolState.routeKey } : {}),
                  ...(oneMoreCheck && previous?.entries ? { entries: previous.entries } : {}),
                  ...(previous?.restock ? { restock: previous.restock } : {}),
                  detail: error.message,
                } satisfies StoredRoutineWatchState,
              }
            : {}),
        },
      });
      if (deferred.count === 1) {
        await deps.jobs.enqueue(routineWakeupJob(routine.id, retryAt));
        if (remoteCheck && previous?.retrying !== true) {
          const label =
            watch.kind === "http" ? "HTTPS" : watch.kind === "restock" ? "restock" : "MCP event";
          await postRoutineWatchMessage(deps, {
            spaceId: routine.spaceId,
            ...target,
            role: "system",
            text: `The **${routine.name}** routine's ${label} check failed: ${error.message} I'll keep checking.`,
          });
        }
      }
      return { run: false };
    }
    const reason = corruptState
      ? "The saved MCP event cursor is invalid."
      : error instanceof Error
        ? error.message
        : String(error);
    const paused = await deps.prisma.routine.updateMany({
      where: { id: routine.id, userId: routine.userId, active: true, nextRunAt: scheduledAt },
      data: {
        active: false,
        nextRunAt: null,
        watchState: {
          checkedAt: now.toISOString(),
          outcome: "failed",
          fingerprint: corruptState ? null : (previous?.fingerprint ?? null),
          ...(mcp ? { mcp } : {}),
          ...(toolState?.installId ? { installId: toolState.installId } : {}),
          ...(toolState?.routeKey ? { routeKey: toolState.routeKey } : {}),
          ...(!corruptState && previous?.entries ? { entries: previous.entries } : {}),
          ...(previous?.restock ? { restock: previous.restock } : {}),
          detail: reason,
        } satisfies StoredRoutineWatchState,
      },
    });
    if (paused.count === 1) {
      await deps.jobs.cancel(routineJobKey(routine.id)).catch(() => undefined);
      await postRoutineWatchMessage(deps, {
        spaceId: routine.spaceId,
        ...target,
        role: "bot",
        text: `I paused the **${routine.name}** routine because its change check failed: ${reason}\n\nReply here and I'll help fix it.`,
      });
    }
    return { run: false };
  }
  // A backlog still runs at the owner's interval. A server can ask us to slow down.
  const base = Math.max(now.getTime(), scheduledAt.getTime());
  const interval = watch.everyMinutes * 60_000;
  const delay = Math.max(interval, outcome.delayMs ?? 0);
  const nextRunAt = new Date(base + delay);
  if (outcome.changed) {
    return {
      run: true,
      state: outcome.state,
      nextRunAt,
      note: outcome.batch
        ? routineMcpEventNote(outcome.batch)
        : watch.kind === "restock"
          ? routineRestockNote(watch.variant, outcome.state.detail)
          : routineWatchNote(
              describeRoutineWatch(watch),
              outcome.state.detail,
              watch.kind === "tool",
            ),
    };
  }
  if (await endWatchPastItsEnd(deps, routine, nextRunAt, scheduledAt)) return { run: false };
  const claimed = await deps.prisma.routine.updateMany({
    where: { id: routine.id, userId: routine.userId, active: true, nextRunAt: scheduledAt },
    data: { nextRunAt, watchState: outcome.state },
  });
  if (claimed.count !== 1) return { run: false };
  if (watch.loud) {
    await postRoutineWatchMessage(deps, {
      spaceId: routine.spaceId,
      ...target,
      role: "system",
      text:
        outcome.state.outcome === "baseline"
          ? `${routine.name} routine: watching for changes`
          : `${routine.name} routine: no changes`,
    });
  }
  await deps.jobs.enqueue(routineWakeupJob(routine.id, nextRunAt));
  return { run: false };
}

/** A line in the routine's thread without a model run. */
export async function postRoutineWatchMessage(
  deps: { prisma: PrismaClient; events: Pick<ThreadEvents, "notify"> },
  input: {
    spaceId: string;
    threadId: string;
    botId: string;
    role: "bot" | "system";
    text: string;
  },
): Promise<void> {
  const blocks =
    input.role === "bot"
      ? [{ kind: "text" as const, text: input.text }]
      : [{ kind: "meta" as const, text: input.text }];
  try {
    const seq = await deps.prisma.$transaction(async (tx) => {
      const message = await createThreadMessageInTransaction(tx, {
        threadId: input.threadId,
        botId: input.botId,
        role: input.role,
        blocks,
      });
      const event = await appendEventInTransaction(tx, {
        spaceId: input.spaceId,
        threadId: input.threadId,
        botId: input.botId,
        type: "thread.message.created",
        payload: { messageId: message.id, role: input.role, blocks },
      });
      return event.seq;
    });
    if (seq !== undefined) await deps.events.notify(input.threadId, seq);
  } catch {
    // Best effort: the routine's state is already saved.
  }
}

export function assertWatchToolReadOnly(tool: string, readOnly: boolean | undefined): void {
  const refusal = watchToolRefusal({ toolName: tool, readOnly, rules: [] });
  if (refusal) throw new RoutineWatchError(refusal);
}

/** Validate without executing a tool or provisioning a computer. */
export async function validateRoutineWatch(
  deps: { connector?: ConnectorProvider; prisma?: PrismaClient },
  watch: RoutineWatch,
  target: { spaceId: string; userId: string; botId: string },
  computer?: { scope: string } | null,
): Promise<WatchBinding | undefined> {
  if (watch.kind === "files" && computer) {
    for (const path of watch.paths ?? [])
      resolveWatchPath(parseComputerMode(computer.scope), target.botId, path);
  }
  if (watch.kind !== "tool" || !deps.connector) return;
  const routine = { ...target, id: "validate", watch, watchState: null };
  const ctx = deps.prisma ? await toolContext(deps.prisma, routine) : context(routine);
  const name = watch.tool ?? "";
  const args = resolveWatchArgs(watch.args ?? {}, new Date());
  let tool = (await deps.connector.discoverTools(ctx)).find((item) => item.name === name);
  if (!tool && deps.connector.resolveCall) {
    try {
      const resolved = await deps.connector.resolveCall(
        { tool: name, args, executionId: ctx.operationId },
        ctx,
      );
      if (resolved) tool = { ...resolved.tool, route: resolved.call.route ?? resolved.tool.route };
    } catch (error) {
      if (isAbortError(error)) throw error;
      getLogger().warn("routine watch tool lookup failed during validation", {
        tool: name,
        error: error instanceof Error ? error.name : "Error",
      });
      throw new RoutineWatchError("Could not look up the integration's tool.");
    }
  }
  if (!tool) throw new RoutineWatchError(`No connected integration has a tool named ${name}.`);
  assertWatchToolReadOnly(name, declaredRead(tool));
  if (!tool.route) return;
  if (tool.route.connectorId === "installed") {
    if (!tool.route.resourceId) throw new RoutineWatchError("The installation is unavailable.");
    return { installId: tool.route.resourceId, installName: tool.providerName };
  }
  return { routeKey: watchRouteKey(tool.route) };
}

/** A batch or explicit-approval tool is never a declared read. */
export function declaredRead(tool: ConnectorTool): boolean | undefined {
  if (tool.explicitApproval) return false;
  return tool.batch ? undefined : tool.readOnly;
}
