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
  StoredRoutineWatchStateSchema,
} from "@rakazo/contracts";
import type { ActionApprovalRule } from "@rakazo/core";
import {
  connectorKindFromToolName,
  connectorToolApprovalIdentity,
  errorMessage,
  isAbortError,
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
import { getLogger } from "@rakazo/logging";
import { privateChatComputer } from "../computers/member-computers.js";
import { sandboxKindCapabilities } from "../computers/sandbox/sandbox-kind-capabilities.js";
import { teamBotWorkspaceDirectory } from "../computers/screens/computer-support.js";
import { connectedContextFor } from "../integrations/connection-context.js";
import { loadPurchaseRedactions } from "../payments/purchase-service.js";
import {
  loadLoginPasswordRedactions,
  shellCommandEnvironment,
  VaultKeyUnavailableError,
} from "../secrets/bot-secrets.js";
import type { SafeWebFetchOptions } from "../web/web-ssrf.js";
import { endWatchPastItsEnd } from "./routine-end.js";
import { computerWatchProfile, readHttp } from "./routine-http-watch.js";
import type { RoutineMcpEventBatch, RoutineMcpEvents } from "./routine-mcp-watch.js";
import { checkRoutineMcpWatch, storedRoutineWatchState } from "./routine-mcp-watch.js";
import { checkRestockPage, compareRestockObservation } from "./routine-restock-watch.js";
import { storedWatchFilter } from "./routine-triggers.js";
import {
  ROUTINE_WATCH_NOTE_START,
  routineMcpEventNote,
  routineNoisyHttpWatchHint,
  routinePageChange,
  routineRestockNote,
  routineWatchNote,
} from "./routine-watch.prompt.js";
import { resolveWatchArgs } from "./routine-watch-args.js";
import {
  blockedMcpWatch,
  pinWatchRoute,
  requireCurrentWatch,
  StaleWatch,
  scheduledWatch,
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
import { clip, readHeldComputer, withWatchComputerLease } from "./routine-watch-lease.js";
import type { Reading } from "./routine-watch-reading.js";
import {
  compareReading,
  readItems,
  sha256,
  stableStringify,
  toolResultText,
} from "./routine-watch-reading.js";
import { CHECK_TIMEOUT_MS } from "./routine-watch-sleep.js";

export {
  RoutineWatchError,
  RoutineWatchRetry,
  RoutineWatchToolFailure,
} from "./routine-watch-errors.js";
export { FILES_SCRIPT } from "./routine-watch-lease.js";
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

/** A busy or still-booting computer is tried again this soon, not counted as a failure. */
const RETRY_AFTER_MS = 60_000;
const MAX_REMOTE_RETRY_MINUTES = 6 * 60;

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
  /** Set when it was made in a member's private chat, whose checks use that member's computer. */
  memberUserId?: string | null;
};

/** A longer page is still watched, but its runs are not told what changed. */
const MAX_KEPT_PAGE_TEXT = 50_000;

export type RoutineWatchOutcome = {
  state: StoredRoutineWatchState;
  /** True when the routine should run now. */
  changed: boolean;
  /** What changed on a web page. Only the run sees it; the saved state never describes page text. */
  pageChange?: string;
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
  if (watch.kind === "files") return watch.paths.join(", ");
  if (watch.kind === "command") return `\`${watch.command}\``;
  // A status URL can contain an access token, so do not copy it into messages.
  if (watch.kind === "http") return "HTTPS endpoint";
  if (watch.kind === "restock")
    return watch.variant ? `product restock (${watch.variant})` : "product restock";
  return watch.tool;
}

export type ComputerCheck = {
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
  if (reading.pageText) {
    if (outcome.changed)
      outcome.pageChange = routinePageChange(
        StoredRoutineWatchStateSchema.safeParse(routine.watchState).data?.pageText,
        reading.pageText,
      );
    if (reading.pageText.length <= MAX_KEPT_PAGE_TEXT) outcome.state.pageText = reading.pageText;
  }
  if (reading.routeKey) outcome.state.routeKey = reading.routeKey;
  if (reading.installId) outcome.state.installId = reading.installId;
  return outcome;
}

/** The watch's condition; one that cannot be read pauses the routine rather than being skipped. */
function watchFilter(routine: RoutineWatchTarget) {
  try {
    return storedWatchFilter(routine);
  } catch (error) {
    if (!(error instanceof JsonColumnMismatchError)) throw error;
    throw new RoutineWatchError("The routine's conditions cannot be read.");
  }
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

export type WatchReading = Reading & { onQuiet?: () => Promise<void> };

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
    const refusal = guarded ? deps.commandRefusal?.(watch.command) : undefined;
    if (refusal) {
      throw new RoutineWatchError(
        `The check command is refused by the desktop-protection guard: ${refusal}.`,
      );
    }
  }
  // The bot may have moved to a team computer since the watch was created.
  const botFolder = watchFolder(mode, bot.id);
  const paths = (watch.kind === "files" ? watch.paths : []).map((path) => {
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

async function readTool(
  deps: RoutineWatchDeps,
  routine: RoutineWatchTarget,
  watch: Extract<RoutineWatch, { kind: "tool" }>,
  now: Date,
  scheduledAt?: Date,
): Promise<Reading & WatchBinding> {
  if (transferredToolWatch(routine.watch)) throw new RoutineWatchError(TRANSFERRED_WATCH_ERROR);
  const connector = deps.connector;
  if (!connector) throw new RoutineWatchError("No integrations are available to check.");
  const ctx = await toolContext(deps.prisma, routine);
  const toolName = watch.tool;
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
      `Could not list the integration's tools: ${errorMessage(error)}`,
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
    failure = errorMessage(error);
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
  const previous = StoredRoutineWatchStateSchema.safeParse(routine.watchState).data;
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
      // Retry once at the normal interval. Never poll faster than the owner requested.
      const remoteCheck =
        watch?.kind === "http" || watch?.kind === "mcp" || watch?.kind === "restock";
      const retryMinutes =
        remoteCheck && previous?.retrying
          ? Math.max(
              watch.everyMinutes,
              Math.min(MAX_REMOTE_RETRY_MINUTES, 2 * (previous.retryMinutes ?? watch.everyMinutes)),
            )
          : undefined;
      const retryAt =
        remoteCheck || watch?.kind === "tool"
          ? nextRoutineWatchAt({ everyMinutes: retryMinutes ?? watch.everyMinutes }, now)
          : new Date(now.getTime() + RETRY_AFTER_MS);
      const deferred = await deps.prisma.routine.updateMany({
        where: scheduledWatch(routine, scheduledAt),
        data: {
          nextRunAt: retryAt,
          ...(remoteCheck || oneMoreCheck
            ? {
                watchState: {
                  checkedAt: now.toISOString(),
                  outcome: "failed",
                  retrying: true,
                  ...(retryMinutes !== undefined ? { retryMinutes } : {}),
                  fingerprint: previous?.fingerprint ?? null,
                  ...(mcp ? { mcp } : {}),
                  ...(toolState?.installId ? { installId: toolState.installId } : {}),
                  ...(toolState?.routeKey ? { routeKey: toolState.routeKey } : {}),
                  ...(oneMoreCheck && previous?.entries ? { entries: previous.entries } : {}),
                  ...(previous?.restock ? { restock: previous.restock } : {}),
                  ...(previous?.pageText ? { pageText: previous.pageText } : {}),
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
    const reason = corruptState ? "The saved MCP event cursor is invalid." : errorMessage(error);
    const paused = await deps.prisma.routine.updateMany({
      where: scheduledWatch(routine, scheduledAt),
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
          ...(previous?.pageText ? { pageText: previous.pageText } : {}),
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
    const consecutiveChanges = (previous?.consecutiveChanges ?? 0) + 1;
    const baseNote = outcome.batch
      ? routineMcpEventNote(outcome.batch)
      : watch.kind === "restock"
        ? routineRestockNote(watch.variant, outcome.state.detail)
        : routineWatchNote(
            // The run may open the page, so it needs to know which one.
            watch.kind === "http" && outcome.pageChange ? watch.url : describeRoutineWatch(watch),
            outcome.pageChange ?? outcome.state.detail,
            watch.kind === "tool" || outcome.pageChange !== undefined,
          );
    const noisyHint =
      watch.kind === "http" &&
      !outcome.pageChange &&
      !watch.track?.length &&
      consecutiveChanges >= 3
        ? routineNoisyHttpWatchHint(consecutiveChanges)
        : "";
    return {
      run: true,
      state: { ...outcome.state, consecutiveChanges },
      nextRunAt,
      note: `${baseNote}${noisyHint}`,
    };
  }
  if (await endWatchPastItsEnd(deps, routine, nextRunAt, scheduledAt)) return { run: false };
  const claimed = await deps.prisma.routine.updateMany({
    where: scheduledWatch(routine, scheduledAt),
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
  const name = watch.tool;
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
