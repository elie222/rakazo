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
  WatchBindingSchema,
} from "@rakazo/contracts";
import type { ActionApprovalRule } from "@rakazo/core";
import {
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
  personalOrOrganizationItemIn,
  reportJsonColumnOnce,
  usableMcpServerIn,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { routineSleepNotAfter, scheduleComputerSleep } from "../computers/computer-idle.js";
import { ComputerBusyError, provisionComputer } from "../computers/computer-lifecycle.js";
import { nativeShellCommandArgv } from "../computers/host/native-shell.js";
import { privateChatComputer } from "../computers/member-computers.js";
import { sandboxKindCapabilities } from "../computers/sandbox/sandbox-kind-capabilities.js";
import {
  resolveBotWorkspaceCwd,
  teamBotWorkspaceDirectory,
} from "../computers/screens/computer-support.js";
import { connectedContextFor } from "../integrations/connection-context.js";
import { isEgressRefused } from "../network/network-address.js";
import { loadPurchaseRedactions } from "../payments/purchase-service.js";
import {
  loadLoginPasswordRedactions,
  shellCommandEnvironment,
  VaultKeyUnavailableError,
} from "../secrets/bot-secrets.js";
import { recordVaultItemUse } from "../secrets/vault/vault-activity.js";
import type { SafeWebFetchOptions } from "../web/web-ssrf.js";
import { fetchSafeHttpRequest } from "../web/web-ssrf.js";
import { endWatchPastItsEnd } from "./routine-end.js";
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
  httpFailureKind,
  RoutineWatchError,
  RoutineWatchRetry,
  RoutineWatchToolFailure,
} from "./routine-watch-errors.js";
import type { Reading } from "./routine-watch-reading.js";
import {
  compareReading,
  MAX_TRACKED_ENTRIES,
  readItems,
  readJsonItems,
  sha256,
  stableStringify,
  toolResultText,
} from "./routine-watch-reading.js";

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
const CHECK_TIMEOUT_MS = 60_000;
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

export async function checkRoutineWatch(
  deps: RoutineWatchDeps,
  routine: RoutineWatchTarget,
  now: Date = new Date(),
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
  const reading: Reading & WatchBinding =
    watch.kind === "http"
      ? await readHttp(deps, watch, routine.id)
      : watch.kind === "tool"
        ? await readTool(deps, routine, watch, now)
        : await readComputer(deps, routine, watch);
  const outcome: RoutineWatchOutcome = compareReading(previous, reading, now, filter);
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

/** A structured public GET, never a shell command or an authenticated server session. */
async function readHttp(
  deps: RoutineWatchDeps,
  watch: RoutineWatch,
  routineId: string,
): Promise<Reading> {
  let response: Awaited<ReturnType<typeof fetchSafeHttpRequest>>;
  try {
    response = await fetchSafeHttpRequest(
      watch.url!,
      { method: "GET" },
      {
        ...deps.http,
        allowedPorts: [443],
        timeoutMs: 15_000,
        maxBytes: 1_000_000,
      },
    );
  } catch (error) {
    getLogger().warn("routine.http_check_failed", {
      "routine.id": routineId,
      "http.failure.kind": httpFailureKind(error),
    });
    // Keep destination refusals permanent even when the transport wraps one in its cause.
    if (isEgressRefused(error)) throw new RoutineWatchError("Could not check the HTTPS endpoint.");
    // Never expose a transport error's URL; it can carry a token in its path or query.
    throw new RoutineWatchRetry("Could not check the HTTPS endpoint.");
  }
  if (response.status === 408 || response.status === 429 || response.status >= 500)
    throw new RoutineWatchRetry(`HTTPS check returned status ${response.status}.`);
  if (response.status < 200 || response.status >= 300)
    throw new RoutineWatchError(`HTTPS check returned status ${response.status}.`);
  if (response.truncated) throw new RoutineWatchError("HTTPS check response is too large.");
  const text = new TextDecoder().decode(response.body);
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    if (watch.track) throw new RoutineWatchError("Tracked HTTP fields require a JSON response.");
    return { fingerprint: sha256(text), detail: null };
  }
  // Bound recursion in the shared JSON comparators before handing them external data.
  const pending = [{ value: data, depth: 0 }];
  while (pending.length) {
    const { value, depth } = pending.pop()!;
    if (value === null || typeof value !== "object") continue;
    if (depth > 64) throw new RoutineWatchError("HTTPS check JSON is too deeply nested.");
    for (const child of Object.values(value)) {
      if (child !== null && typeof child === "object")
        pending.push({ value: child, depth: depth + 1 });
    }
  }
  // Store only a fingerprint: endpoint data must not become trusted instructions or internal tool output.
  const fingerprint = watch.track
    ? readJsonItems(data, watch.track).fingerprint
    : sha256(stableStringify(data));
  return { fingerprint, detail: null };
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

async function readComputer(
  deps: RoutineWatchDeps,
  routine: RoutineWatchTarget,
  watch: RoutineWatch,
): Promise<Reading> {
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
  let computer: Awaited<ReturnType<typeof provisionComputer>>;
  try {
    computer = await getLogger().withContext({ reason: "watch", watchKind: watch.kind }, () =>
      provisionComputer(deps, computerId, {
        ...ctx,
        signal: AbortSignal.timeout(PROVISION_TIMEOUT_MS),
      }),
    );
  } catch (error) {
    if (error instanceof ComputerBusyError || isAbortError(error) || isTimeoutError(error)) {
      throw new RoutineWatchRetry();
    }
    throw new RoutineWatchError(`Could not start the bot's computer: ${errorText(error)}`);
  }
  scheduleComputerSleep(
    deps.jobs,
    bot.computer.id,
    computer.started === true ? routineSleepNotAfter() : undefined,
  );
  // The check's own time budget starts once the computer is up.
  const botFolder = watchFolder(mode, bot.id);
  const cwd = resolveBotWorkspaceCwd(mode, bot.id, undefined);
  ctx.signal = AbortSignal.timeout(CHECK_TIMEOUT_MS);

  if (watch.kind === "command") {
    // Runs this shell command on the bot's computer every interval, in its folder,
    // without a model or per-run approval: equivalent to the bot running it itself.
    const shellEnvironment = sandboxKindCapabilities(bot.computer.kind).nativeShell
      ? await deps.sandbox.environment?.(computer, ctx)
      : undefined;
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
    const stderr = redactSecrets(result.stderr, revealed);
    if (result.code !== 0) {
      throw new RoutineWatchError(
        `The check command exited with ${result.code}${stderr ? `: ${clip(stderr)}` : "."}`,
      );
    }
    // Pass the raw JSON. Parsing it here makes a `content` array look like an MCP envelope
    // on the second parse, and the watch pauses.
    if (watch.track) return readItems(result.stdout, watch.track, revealed);
    const stdout = redactSecrets(result.stdout, revealed);
    return { fingerprint: sha256(stdout), detail: clip(stdout) || null };
  }

  const paths = (watch.paths ?? []).map((path) => {
    const resolved = resolveWatchPath(mode, bot.id, path);
    const relative = posix.relative(botFolder, resolved);
    // Inside the workspace, pass the path relative to the provider's working
    // directory so a desktop computer resolves it under its own home.
    const outside = relative === ".." || relative.startsWith("../");
    if (mode !== "team" && (outside || posix.isAbsolute(relative))) return resolved;
    // `./` keeps a name such as `-reports` from being read as a `find` option.
    return !relative ? "." : outside ? relative : `./${relative}`;
  });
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
    ? { fingerprint, detail: `${count} watched files; something among them changed.` }
    : { fingerprint, entries, detail: null };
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
      if (event.type === "stdout") stdout += event.data;
      else if (event.type === "stderr") stderr += event.data;
      else if (event.type === "exit") code = event.code;
    }
  } catch (error) {
    throw new RoutineWatchError(`The check could not run on the computer: ${errorText(error)}`);
  }
  return { stdout, stderr, code };
}

// A schedule edit can reset the reading without changing which tool is watched.
export function watchBinding(
  routine: Pick<RoutineWatchTarget, "id" | "watch" | "watchState">,
): WatchBinding {
  const state = storedRoutineWatchState(routine);
  if (state?.installId || state?.routeKey) return WatchBindingSchema.parse(state);
  return WatchBindingSchema.parse(routine.watch);
}

// Keep routing identity private. A catalog revision can change without moving the tool.
function watchRouteKey(route: ConnectorTool["route"]) {
  if (!route || route.connectorId === "installed") return undefined;
  return sha256(
    JSON.stringify([route.connectorId, route.resourceId, route.connectionId, route.toolName]),
  );
}

// A personal server wins slug collisions. If policy hides it, a saved name must
// never send the watch's arguments to the shared server that takes its place.
async function blockedMcpWatch(prisma: PrismaClient, routine: RoutineWatchTarget, tool: string) {
  if (!tool.startsWith("mcp__")) return false;
  const { botId, spaceId, userId } = routine;
  const blocked = await prisma.mcpServer.findMany({
    where: {
      AND: [
        personalOrOrganizationItemIn(routine),
        { OR: [{ allBots: true }, { assignments: { some: { botId, spaceId, userId } } }] },
      ],
      enabled: true,
      NOT: await usableMcpServerIn(prisma, routine),
    },
    select: { slug: true },
  });
  // The replacement action cannot identify the original separator. Both a slug
  // and an action can contain "__", so every matching hidden prefix matters.
  return blocked.some(({ slug }) => tool.startsWith(`mcp__${slug}__`));
}

async function readTool(
  deps: RoutineWatchDeps,
  routine: RoutineWatchTarget,
  watch: RoutineWatch,
  now: Date,
): Promise<Reading & WatchBinding> {
  const connector = deps.connector;
  if (!connector) throw new RoutineWatchError("No integrations are available to check.");
  const ctx = await toolContext(deps.prisma, routine);
  const toolName = watch.tool ?? "";
  const { installId: previousId, routeKey } = watchBinding(routine);
  const { installedWatchName } = await import("../integrations/installed-api-tools.js");
  const lookupName = routeKey
    ? toolName
    : await installedWatchName(deps.prisma, routine, toolName, previousId);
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
    : tools.find(
        (candidate) =>
          (candidate.name === toolName || candidate.name === lookupName) &&
          (!previousId ||
            (candidate.route?.connectorId === "installed" &&
              candidate.route.resourceId === previousId)),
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
    rules: (await listApprovalRules(deps.prisma, {
      userId: routine.userId,
      spaceId: routine.spaceId,
    })) as ActionApprovalRule[],
  });
  if (refusal) throw new RoutineWatchError(refusal);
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
  let outcome: RoutineWatchOutcome;
  try {
    if (!watch) throw new RoutineWatchError("The change trigger's settings are not valid.");
    if (target.sharedComputerOff && (watch.kind === "files" || watch.kind === "command"))
      throw new RoutineWatchError(PRIVATE_CHAT_COMPUTER_OFF);
    outcome = await checkRoutineWatch(deps, routine, now);
  } catch (error) {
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
    const oneMoreCheck = error instanceof RoutineWatchToolFailure && previous?.retrying !== true;
    // Defer a key outage instead of pausing the routine.
    if (
      oneMoreCheck ||
      error instanceof RoutineWatchRetry ||
      error instanceof VaultKeyUnavailableError
    ) {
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
  // The API composition root has a registry, not the run's authorized connector.
  // Without that provider, tool metadata must be checked by readTool at runtime.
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
    return { installId: tool.route.resourceId };
  }
  return { routeKey: watchRouteKey(tool.route) };
}

/** A batch or explicit-approval tool is never a declared read. */
export function declaredRead(tool: ConnectorTool): boolean | undefined {
  if (tool.explicitApproval) return false;
  return tool.batch ? undefined : tool.readOnly;
}
