import path from "node:path";
import type { AgentToolExecutionResult, ProcessEvent } from "@rakazo/adapter-kit";
import type { ApprovalMode } from "@rakazo/core";
import { redactSecrets } from "@rakazo/core";
import { sandboxCommandTimeoutMs } from "@rakazo/core/node/sandbox-command";
import { bestEffort, getLogger } from "@rakazo/logging";
import { internalAgentToolResult } from "../../approvals/approval-effect.js";
import type { HostComputerEnvironment } from "../../computers/host/host-computer-protocol.js";
import { nativeShellCommandArgv } from "../../computers/host/native-shell.js";
import {
  hasScreenControl,
  USER_COMPUTER_ACT_TOOL,
  USER_COMPUTER_OBSERVE_TOOL,
  USER_COMPUTER_SCREEN_TOOLS,
  USER_COMPUTER_SHELL_TOOL,
  USER_COMPUTER_TOOLS,
  userComputerAppName,
} from "../../computers/host/user-computer-tools.js";
import type { UserDevice, UserDeviceGateway } from "../../computers/host/user-device-protocol.js";
import {
  isRunningShellCommand,
  observeShellCommand,
  SHELL_STILL_RUNNING_NOTICE,
} from "../../computers/sandbox/shell-command-stream.js";
import type {
  HostScreenAction,
  HostScreenActResult,
  HostScreenObservation,
} from "../../computers/screens/host-screen.js";
import {
  hostScreenMethods,
  screenTargetError,
  windowsScreenActionError,
} from "../../computers/screens/host-screen.js";
import { USE_TOOL } from "../../tools/builtin.tool-definition.js";
import type { RunContext } from "../assembly/run-context.js";
import { isRunTaintedBeyondOwnComputer } from "../assembly/run-context.js";
import type { ToolCall } from "./run-tool-gate.js";

export {
  hasScreenControl,
  USER_COMPUTER_ACT_TOOL,
  USER_COMPUTER_OBSERVE_TOOL,
  USER_COMPUTER_SCREEN_TOOLS,
  USER_COMPUTER_SHELL_TOOL,
  USER_COMPUTER_TOOLS,
  userComputerAppName,
};

/** Whether the run's owner has a desktop paired, or could pair one. */
export type UserComputerState = "paired" | "unpaired" | undefined;

const USER_COMPUTER_UNAVAILABLE =
  'The user\'s computer is not connected. If the task needs it, ask them to open the Rakazo desktop app and turn on "Let bots use this computer" in its settings.';

/**
 * Whose own computer this run may reach: the bot owner's, when their own message started it or it
 * is one of their routines they let use it (see routineRunUsesOwnerComputer). Other routines,
 * webhooks, channels, other bots and other people's messages reach no one's.
 */
export function userComputerOwner(input: {
  trigger: string;
  sourceRole: string | undefined;
  messagingChannelRun: boolean;
  runUserId: string;
  botUserId: string;
  ownerComputerRoutine: boolean;
}): string | undefined {
  if (input.messagingChannelRun || input.runUserId !== input.botUserId) return undefined;
  const allowed =
    input.trigger === "routine"
      ? input.ownerComputerRoutine
      : (input.trigger === "user" || input.trigger === "follow_up") && input.sourceRole === "user";
  return allowed ? input.runUserId : undefined;
}

/**
 * The user's own computer asks a person first in Ask and Auto, whatever the rules allow, until they
 * choose "Allow in this space"; Never ask runs it, since pairing was consent, and a block refuses it. These tools run
 * only in the user's own runs (see userComputerOwner), so any effect of them past "intended" in
 * this space traces back to that approval. Removing every paired computer ends it, so pairing again
 * asks again. Screen control is approved per app. A routine runs unattended, so once it has read
 * outside content, such as a fetched page, every call asks again whatever the mode or earlier
 * approvals. The owner's own computer output does not count, so a routine can take several steps.
 */
export async function userComputerGate(
  ctx: RunContext,
  blocked: boolean,
  name: string,
  args: Record<string, unknown>,
  mode: ApprovalMode,
): Promise<"deny" | "allow" | "ask"> {
  if (blocked) return "deny";
  if (ctx.run.trigger === "routine" && (await isRunTaintedBeyondOwnComputer(ctx))) return "ask";
  // Pairing the desktop was the owner's consent; Never ask does not ask again.
  if (mode === "never") return "allow";
  const { deps, run } = ctx;
  const pairedSince = await deps.userDevices?.pairedSince(run.userId);
  if (!pairedSince) return "ask";
  if (!USER_COMPUTER_SCREEN_TOOLS.has(name)) {
    const where = computerApprovalWhere(run, pairedSince);
    const allowed = await deps.prisma.externalEffect.findFirst({
      where: { ...where, kind: USER_COMPUTER_SHELL_TOOL },
      select: { id: true },
    });
    if (allowed) return "allow";
    // A reopened grant keeps its original createdAt, so the cutoff query misses it.
    return (await reopenedShellGrant(deps.prisma, run, pairedSince)) ? "allow" : "ask";
  }
  const app = userComputerAppName(args.app).toLowerCase();
  if (!app) return "ask";
  return (await screenApprovalId(deps.prisma, run, pairedSince, app)) ? "allow" : "ask";
}

const COMPUTER_GRANT_STATUSES = ["approved", "executing", "completed", "uncertain"] as const;
// These tools are never auto-reviewed, so this column can hold the grant instant. createdAt
// stays put because it is the approved-effect replay order. updatedAt cannot: answering the
// card rewrites it, and that clock can sit behind the cutoff.
const COMPUTER_GRANT_STAMP_PREFIX = "computer-grant@";

function computerApprovalWhere(run: { userId: string; spaceId: string }, pairedSince: Date) {
  return {
    spaceId: run.spaceId,
    status: { in: [...COMPUTER_GRANT_STATUSES] },
    createdAt: { gt: pairedSince },
    run: { userId: run.userId },
  };
}

function recordedAfterGrantCutoff(
  createdAt: Date | null | undefined,
  pairedSince: Date | null | undefined,
  reviewModel?: string | null,
): boolean {
  if (!pairedSince) return false;
  if (createdAt && createdAt.getTime() > pairedSince.getTime()) return true;
  return grantStampAfterCutoff(reviewModel, pairedSince);
}
const reopenedComputerApprovalAt = (pairedSince: Date | null | undefined): Date =>
  pairedSince ? new Date(Math.max(Date.now(), pairedSince.getTime() + 1)) : new Date();

function computerGrantStamp(pairedSince: Date): string {
  return `${COMPUTER_GRANT_STAMP_PREFIX}${reopenedComputerApprovalAt(pairedSince).toISOString()}`;
}

function grantStampAfterCutoff(reviewModel: string | null | undefined, pairedSince: Date): boolean {
  if (!reviewModel?.startsWith(COMPUTER_GRANT_STAMP_PREFIX)) return false;
  const stamped = new Date(reviewModel.slice(COMPUTER_GRANT_STAMP_PREFIX.length));
  return Number.isFinite(stamped.getTime()) && stamped.getTime() > pairedSince.getTime();
}

async function reopenedShellGrant(
  prisma: RunContext["deps"]["prisma"],
  run: { userId: string; spaceId: string },
  pairedSince: Date,
): Promise<boolean> {
  const stamped = await prisma.externalEffect.findMany({
    where: {
      spaceId: run.spaceId,
      status: { in: [...COMPUTER_GRANT_STATUSES] },
      run: { userId: run.userId },
      kind: USER_COMPUTER_SHELL_TOOL,
      reviewModel: { startsWith: COMPUTER_GRANT_STAMP_PREFIX },
    },
    select: { reviewModel: true },
  });
  return stamped.some((row) => grantStampAfterCutoff(row.reviewModel, pairedSince));
}

export async function reopenComputerApprovalBeforeGrant(
  ctx: RunContext,
  input: {
    name: string;
    plan: "ask" | "allow" | "judge" | "deny";
    effect: { id: string; createdAt: Date | null; reviewModel?: string | null };
    ask: () => Promise<unknown>;
    pause: () => unknown;
    renewLease: () => Promise<boolean>;
  },
): Promise<{ result: unknown } | undefined> {
  // Date past the cutoff while this worker holds the lease. Match id and approved.
  if (!(USER_COMPUTER_TOOLS.has(input.name) && input.plan === "ask")) return undefined;
  const pairedSince = await ctx.deps.userDevices?.pairedSince(ctx.run.userId);
  if (recordedAfterGrantCutoff(input.effect.createdAt, pairedSince, input.effect.reviewModel))
    return undefined;
  const ownsRun = await input.renewLease();
  if (!ownsRun) return { result: input.pause() };
  const reopened = await ctx.deps.prisma.externalEffect.updateMany({
    where: { id: input.effect.id, status: "approved" },
    // No cutoff still dates the row. A paired reopen must not, or replay order moves.
    data: pairedSince
      ? { status: "intended", reviewModel: computerGrantStamp(pairedSince) }
      : { status: "intended", createdAt: reopenedComputerApprovalAt(pairedSince) },
  });
  if (reopened.count === 1) return { result: await input.ask() };
  const current = await ctx.deps.prisma.externalEffect.findUnique({
    where: { id: input.effect.id },
  });
  if (current?.status === "intended") return { result: await input.ask() };
  return undefined;
}

export async function screenApprovalId(
  prisma: RunContext["deps"]["prisma"],
  run: { userId: string; spaceId: string },
  pairedSince: Date,
  app: string | { bundleId: string },
  live?: { deviceId: string; approvalId?: string },
): Promise<string | undefined> {
  const recorded = computerApprovalWhere(run, pairedSince);
  const where = {
    spaceId: recorded.spaceId,
    status: recorded.status,
    run: recorded.run,
    // A reopened grant keeps createdAt, so the cutoff alone would miss it.
    OR: [
      { createdAt: { gt: pairedSince } },
      { reviewModel: { startsWith: COMPUTER_GRANT_STAMP_PREFIX } },
    ],
    ...(live && {
      // Unattended routines can use this device but cannot establish live chat consent.
      run: {
        userId: run.userId,
        trigger: { in: ["user", "follow_up"] },
        sourceMessage: { role: "user", authorUserId: run.userId },
        bot: { conversationMode: "private" },
      },
      status: "completed" as const,
      result: { path: ["deviceId"], equals: live.deviceId },
      ...(live.approvalId && { id: live.approvalId }),
    }),
  };
  // A Mac live grant must match the identity the driver observed, not a requested display name.
  if (typeof app !== "string") {
    const match = await prisma.externalEffect.findFirst({
      where: {
        ...where,
        kind: { in: [...USER_COMPUTER_SCREEN_TOOLS] },
        status: "completed",
        AND: [{ result: { path: ["bundleId"], equals: app.bundleId } }],
      },
      select: { id: true, reviewModel: true },
    });
    return match && screenStampStillValid(match.reviewModel, pairedSince) ? match.id : undefined;
  }
  // Every screen action records an effect, so page through them rather than cap the search.
  let cursor: string | undefined;
  for (;;) {
    const page = await prisma.externalEffect.findMany({
      where: {
        ...where,
        kind: { in: [...USER_COMPUTER_SCREEN_TOOLS] },
      },
      select: { id: true, request: true, reviewModel: true },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: SCREEN_APPROVAL_PAGE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    const match = page.find(
      (effect) =>
        screenStampStillValid(effect.reviewModel, pairedSince) &&
        userComputerAppName((effect.request as { app?: unknown } | null)?.app).toLowerCase() ===
          app,
    );
    if (match || live?.approvalId || page.length < SCREEN_APPROVAL_PAGE) return match?.id;
    cursor = page.at(-1)!.id;
  }
}

const SCREEN_APPROVAL_PAGE = 200;

/** Rows the cutoff query already returned have no stamp. A stamp has to be in this grant. */
function screenStampStillValid(reviewModel: string | null | undefined, pairedSince: Date): boolean {
  return (
    typeof reviewModel !== "string" ||
    !reviewModel.startsWith(COMPUTER_GRANT_STAMP_PREFIX) ||
    grantStampAfterCutoff(reviewModel, pairedSince)
  );
}

/** The working directory on the user's computer: their home or a folder inside it. */
export function userComputerCwd(environment: HostComputerEnvironment, cwd: unknown): string {
  const paths = environment.platform === "win32" ? path.win32 : path.posix;
  const requested = typeof cwd === "string" ? cwd.trim() : "";
  if (!requested || requested === "~") return environment.home;
  const expanded = /^~[\\/]/.test(requested)
    ? paths.join(environment.home, requested.slice(2))
    : requested;
  const resolved = paths.resolve(environment.home, expanded);
  const relative = paths.relative(environment.home, resolved);
  if (relative === ".." || relative.startsWith(`..${paths.sep}`) || paths.isAbsolute(relative))
    throw new Error("cwd must be inside the user's home folder; cd elsewhere within the command");
  return resolved;
}

export async function lastDeviceValue<T>(values: AsyncIterable<T>): Promise<T> {
  let result: { value: T } | undefined;
  for await (const value of values) result = { value };
  if (!result) throw new Error("no response");
  return result.value;
}

/** Checked again at execution: the desktop can disconnect or be revoked after the offer. */
async function connectedUserComputer(ctx: RunContext, computerId?: string) {
  const owner = ctx.source.userComputerOwner;
  const devices = ctx.deps.userDevices;
  if (!owner || !devices) return undefined;
  let device: UserDevice | null;
  try {
    device = await devices.connected(owner, computerId);
  } catch (error) {
    // A failed lookup is not a disconnected computer: asking the user to reconnect would mislead.
    getLogger().warn("user_computer.lookup_failed", { error });
    return { error: LOOKUP_FAILED };
  }
  return device ? { owner, devices, device } : undefined;
}

/** Why the computer a call reaches cannot run that tool: offered while any paired one can. */
function userComputerMismatch(
  name: string,
  device: { platform?: string; screenOnly?: boolean },
  actions?: readonly HostScreenAction[],
): string | undefined {
  if (USER_COMPUTER_SCREEN_TOOLS.has(name)) {
    if (!hasScreenControl(device.platform)) return NO_SCREEN_CONTROL;
    return device.platform === "win32" && actions ? windowsScreenActionError(actions) : undefined;
  }
  return device.screenOnly ? SCREEN_ONLY : undefined;
}

/**
 * Checked before the approval card, so the user is not asked about a call that computer cannot
 * run. Offline or unchecked is left to the call, which reports it.
 */
export async function userComputerCallRefusal(
  ctx: RunContext,
  name: string,
  args: Record<string, unknown>,
): Promise<
  | { reason: "user_computer_invalid_arguments" | "user_computer_unsupported"; message: string }
  | undefined
> {
  const actions = name === USER_COMPUTER_ACT_TOOL ? parseScreenActions(args.actions) : undefined;
  if (typeof actions === "string")
    return { reason: "user_computer_invalid_arguments", message: actions };
  if (USER_COMPUTER_SCREEN_TOOLS.has(name) && !userComputerAppName(args.app))
    return { reason: "user_computer_invalid_arguments", message: INVALID_APP };
  const target = requestedComputer(args);
  if (target.error) return { reason: "user_computer_invalid_arguments", message: target.error };
  const connected = await connectedUserComputer(ctx, target.computerId);
  if (!connected || "error" in connected) return undefined;
  const mismatch = userComputerMismatch(name, connected.device, actions);
  return mismatch ? { reason: "user_computer_unsupported", message: mismatch } : undefined;
}

const INVALID_APP = "app must name an app on the user's computer.";
const LOOKUP_FAILED = "Could not reach the user's computer just now. Try again shortly.";

const TARGET_UNAVAILABLE =
  "The selected computer is disconnected or not allowed for this user. Use user_computer_list to see available computers.";
const SCREEN_ONLY =
  "That computer allows screen control only. Use the screen tools, or pass another computerId from user_computer_list.";
const NO_SCREEN_CONTROL =
  "That computer has no screen control. Use user_computer_list and pass the computerId of a Mac or Windows computer.";

function requestedComputer(args: Record<string, unknown>): { computerId?: string; error?: string } {
  const { computerId } = args;
  if (computerId === undefined) return {};
  if (
    typeof computerId !== "string" ||
    !computerId ||
    computerId.length > 64 ||
    computerId !== computerId.trim()
  )
    return { error: "computerId must match an id from user_computer_list exactly." };
  return { computerId };
}

/**
 * A paused turn's calls whose paired computer is offline now, so restoring it waits as it would
 * for a tool not offered. An id that is not paired, or a failed lookup, is left to the call.
 */
export async function offlineUserComputerCalls(
  devices: UserDeviceGateway,
  owner: string,
  calls: readonly { id: string; name: string; arguments: Record<string, unknown> }[],
): Promise<Set<string>> {
  const offline = new Set<string>();
  // Screen tools are deferred, so the model reaches them through use_tool.
  const unwrapped = calls.map((call) =>
    call.name === USE_TOOL &&
    call.arguments.arguments &&
    typeof call.arguments.arguments === "object"
      ? {
          id: call.id,
          name: String(call.arguments.name),
          arguments: call.arguments.arguments as Record<string, unknown>,
        }
      : call,
  );
  if (!unwrapped.some((call) => USER_COMPUTER_TOOLS.has(call.name))) return offline;
  const computers = await bestEffort("list the paused call's computers", devices.list(owner));
  if (!computers?.length) return offline;
  for (const call of unwrapped) {
    if (!USER_COMPUTER_TOOLS.has(call.name)) continue;
    const target = requestedComputer(call.arguments);
    if (target.error) continue;
    if (target.computerId) {
      const named = computers.filter((computer) => computer.deviceId === target.computerId);
      if (named.length && !named.some((computer) => computer.connected)) offline.add(call.id);
      continue;
    }
    // Without an id it waits while a paired computer could run it but none of those is connected.
    // Otherwise it resumes, and a refusal tells the bot which computerId to pass.
    const able = computers.filter((computer) => !userComputerMismatch(call.name, computer));
    if (able.length && !able.some((computer) => computer.connected)) offline.add(call.id);
  }
  return offline;
}

export async function userComputerList(ctx: RunContext, call: ToolCall) {
  const owner = ctx.source.userComputerOwner;
  const devices = ctx.deps.userDevices;
  if (!owner || !devices) return call.finish({ error: USER_COMPUTER_UNAVAILABLE });
  const computers = (await devices.list(owner))
    .filter((device) => device.connected)
    .map((device) => ({
      computerId: device.deviceId,
      name: device.name,
      platform: device.platform,
      bound: device.bound === true,
    }));
  return call.finish({ computers });
}

export async function userComputerShell(ctx: RunContext, call: ToolCall) {
  const { bot, runId } = ctx;
  const target = requestedComputer(call.args);
  if (target.error) return call.finish({ error: target.error });
  const connected = await connectedUserComputer(ctx, target.computerId);
  if (!connected)
    return call.finish({
      error: target.computerId ? TARGET_UNAVAILABLE : USER_COMPUTER_UNAVAILABLE,
    });
  if ("error" in connected) return call.finish(connected);
  const mismatch = userComputerMismatch(call.name, connected.device);
  if (mismatch) return call.finish({ error: mismatch });
  const { owner, devices } = connected;
  const { deviceId } = connected.device;
  const { signal } = ctx.context;
  const command = String(call.args.command ?? "");
  try {
    // The device only executes for a provisioned bot; provisioning is idempotent.
    await lastDeviceValue(
      devices.request(owner, { method: "provision", botId: bot.id, runId }, signal, deviceId),
    );
    const environment = await lastDeviceValue(
      devices.request<HostComputerEnvironment>(
        owner,
        { method: "environment", botId: bot.id, runId },
        signal,
        deviceId,
      ),
    );
    const observed = await observeShellCommand(
      devices.request<ProcessEvent>(
        owner,
        {
          method: "execute",
          botId: bot.id,
          runId,
          command: {
            argv: nativeShellCommandArgv(command, environment),
            cwd: userComputerCwd(environment, call.args.cwd),
            timeoutMs: sandboxCommandTimeoutMs(),
          },
        },
        signal,
        deviceId,
      ),
      { secrets: ctx.secrets },
    );
    if (!observed.completion) return call.finish(observed.result);
    void observed.completion.catch(() => undefined);
    const returned = await call.finish({ ...observed.result, notice: SHELL_STILL_RUNNING_NOTICE });
    if (isRunningShellCommand(returned)) call.observer?.onShellStillRunning?.(observed.completion);
    return returned;
  } catch (error) {
    if (signal.aborted) throw error;
    const reason = redactSecrets(
      error instanceof Error ? error.message : "command failed",
      ctx.secrets,
    );
    return call.finish({ error: `The user's computer did not finish the command: ${reason}` });
  }
}

export function userComputerObserve(ctx: RunContext, call: ToolCall) {
  const query = typeof call.args.query === "string" ? call.args.query.trim() : "";
  return userComputerScreen(ctx, call, {
    method: "screenObserve",
    app: userComputerAppName(call.args.app),
    ...(query ? { query } : {}),
  });
}

function parseScreenActions(value: unknown): HostScreenAction[] | string {
  const actions = hostScreenMethods.screenAct.actions.safeParse(value);
  if (actions.success) return screenTargetError(actions.data) ?? actions.data;
  const issue = actions.error.issues[0];
  const where = issue?.path.length ? `actions.${issue.path.join(".")}: ` : "actions: ";
  return `${where}${issue?.message ?? "invalid"}`;
}

export function userComputerAct(ctx: RunContext, call: ToolCall) {
  const actions = parseScreenActions(call.args.actions);
  if (typeof actions === "string") return call.finish({ error: actions });
  return userComputerScreen(ctx, call, {
    method: "screenAct",
    app: userComputerAppName(call.args.app),
    actions,
  });
}

type ScreenRequest =
  | { method: "screenObserve"; app: string; query?: string }
  | { method: "screenAct"; app: string; actions: HostScreenAction[] };

/** The device gets the app name the approval card showed, never the raw argument. */
async function userComputerScreen(ctx: RunContext, call: ToolCall, request: ScreenRequest) {
  if (!request.app) return call.finish({ error: INVALID_APP });
  const target = requestedComputer(call.args);
  if (target.error) return call.finish({ error: target.error });
  const connected = await connectedUserComputer(ctx, target.computerId);
  if (!connected)
    return call.finish({
      error: target.computerId ? TARGET_UNAVAILABLE : USER_COMPUTER_UNAVAILABLE,
    });
  if ("error" in connected) return call.finish(connected);
  const mismatch = userComputerMismatch(
    call.name,
    connected.device,
    request.method === "screenAct" ? request.actions : undefined,
  );
  if (mismatch) return call.finish({ error: mismatch });
  const { owner, devices } = connected;
  const { deviceId } = connected.device;
  const { signal } = ctx.context;
  try {
    const value = await lastDeviceValue(
      devices.request<HostScreenObservation | HostScreenActResult>(
        owner,
        { ...request, botId: ctx.bot.id, runId: ctx.runId },
        signal,
        deviceId,
      ),
    );
    if (request.method === "screenObserve")
      return call.finish(
        screenToolResult(ctx, deviceId, value as HostScreenObservation, "observed"),
      );
    const acted = value as HostScreenActResult;
    const total = request.actions.length;
    const note = `completed ${acted.completed} of ${total} action${total === 1 ? "" : "s"}${
      acted.error ? `; stopped: ${redactSecrets(acted.error, ctx.secrets)}` : ""
    }`;
    return call.finish(
      acted.observation
        ? screenToolResult(ctx, deviceId, acted.observation, note)
        : { completed: acted.completed, ...(acted.error ? { error: note } : {}) },
    );
  } catch (error) {
    if (signal.aborted) throw error;
    const reason = redactSecrets(
      error instanceof Error ? error.message : "screen control failed",
      ctx.secrets,
    );
    return call.finish({ error: `The user's computer did not finish: ${reason}` });
  }
}

/** Only device and app identity, window title and size are stored; the rows and screenshot reach the model alone. */
function screenToolResult(
  ctx: RunContext,
  deviceId: string,
  observation: HostScreenObservation,
  note: string,
): AgentToolExecutionResult {
  const image = ctx.computer.acceptsImages ? observation.image : undefined;
  const details = {
    app: observation.app,
    ...(observation.bundleId ? { bundleId: observation.bundleId } : {}),
    ...(observation.title ? { title: redactSecrets(observation.title, ctx.secrets) } : {}),
    ...(image ? { width: image.width, height: image.height } : {}),
  };
  return internalAgentToolResult({
    kind: "agent_tool_result",
    content: [
      {
        type: "text",
        text: `${note}\n${JSON.stringify(details)}\n${redactSecrets(observation.tree, ctx.secrets)}`,
      },
      ...(image ? [{ type: "image" as const, data: image.data, mimeType: image.mimeType }] : []),
    ],
    details: { ...details, deviceId },
  });
}
