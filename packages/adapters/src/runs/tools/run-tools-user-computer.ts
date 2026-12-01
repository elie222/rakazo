import path from "node:path";
import type { AgentToolExecutionResult, ProcessEvent } from "@rakazo/adapter-kit";
import type { ApprovalMode } from "@rakazo/core";
import { redactSecrets } from "@rakazo/core";
import { sandboxCommandTimeoutMs } from "@rakazo/core/node/sandbox-command";
import { bestEffort, getLogger } from "@rakazo/logging";
import { z } from "zod";
import { settleUncertainEffect, uncertainEffectResult } from "../../approvals/approval-effect.js";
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
  HOST_SCREEN_MAX_ACTIONS,
  hostScreenAction,
  hostScreenObservation,
} from "../../computers/screens/host-screen.js";
import type { DesktopObserveRequest } from "../../devices/execution/desktop-observe-invocation.js";
import {
  claimDesktopObserveInvocation,
  completeDesktopObserveInvocation,
  desktopObserveRequest,
  refuseQueuedDesktopObserveInvocation,
} from "../../devices/execution/desktop-observe-invocation.js";
import { DesktopHostResponseError } from "../../devices/transport/desktop-forwarding.js";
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
  const where = {
    spaceId: run.spaceId,
    status: { in: ["approved", "executing", "completed", "uncertain"] },
    createdAt: { gte: pairedSince },
    run: { userId: run.userId },
  };
  if (!USER_COMPUTER_SCREEN_TOOLS.has(name)) {
    const allowed = await deps.prisma.externalEffect.findFirst({
      where: { ...where, kind: USER_COMPUTER_SHELL_TOOL },
      select: { id: true },
    });
    return allowed ? "allow" : "ask";
  }
  const app = userComputerAppName(args.app).toLowerCase();
  if (!app) return "ask";
  // Every screen action records an effect, so page through them rather than cap the search.
  let cursor: string | undefined;
  for (;;) {
    const page = await deps.prisma.externalEffect.findMany({
      where: { ...where, kind: { in: [...USER_COMPUTER_SCREEN_TOOLS] } },
      select: { id: true, request: true },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: SCREEN_APPROVAL_PAGE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    if (
      page.some(
        (effect) =>
          userComputerAppName((effect.request as { app?: unknown } | null)?.app).toLowerCase() ===
          app,
      )
    )
      return "allow";
    if (page.length < SCREEN_APPROVAL_PAGE) return "ask";
    cursor = page.at(-1)!.id;
  }
}

const SCREEN_APPROVAL_PAGE = 200;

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

async function lastValue<T>(values: AsyncIterable<T>): Promise<T> {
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
): string | undefined {
  if (USER_COMPUTER_SCREEN_TOOLS.has(name))
    return hasScreenControl(device.platform) ? undefined : NO_SCREEN_CONTROL;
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
): Promise<string | undefined> {
  const target = requestedComputer(args);
  if (target.error) return undefined;
  const connected = await connectedUserComputer(ctx, target.computerId);
  return connected && !("error" in connected)
    ? userComputerMismatch(name, connected.device)
    : undefined;
}

const LOOKUP_FAILED = "Could not reach the user's computer just now. Try again shortly.";

const TARGET_UNAVAILABLE =
  "The selected computer is disconnected or not allowed for this user. Use user_computer_list to see available computers.";
const SCREEN_ONLY =
  "That computer allows screen control only. Use the screen tools, or pass another computerId from user_computer_list.";
const NO_SCREEN_CONTROL =
  "That computer has no screen control. Use user_computer_list and pass the computerId of a Mac or Windows computer.";

function requestedComputer(args: Record<string, unknown>): { computerId?: string; error?: string } {
  if (args.computerId === undefined) return {};
  if (typeof args.computerId !== "string" || !args.computerId.trim() || args.computerId.length > 64)
    return { error: "computerId must be a non-empty computer id from user_computer_list." };
  return { computerId: args.computerId };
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
    await lastValue(
      devices.request(owner, { method: "provision", botId: bot.id, runId }, signal, deviceId),
    );
    const environment = await lastValue(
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

const screenActions = z.array(hostScreenAction).min(1).max(HOST_SCREEN_MAX_ACTIONS);

function observationInput(args: Record<string, unknown>) {
  const query = typeof args.query === "string" ? args.query.trim() : "";
  return {
    app: userComputerAppName(args.app),
    ...(query ? { query } : {}),
  };
}

export class DesktopObservationRefusal extends Error {}

/** Freeze the selected paired computer in the original effect before displaying its approval. */
export async function enrolledObservation(
  ctx: RunContext,
  args: Record<string, unknown>,
  checkPlatform: boolean,
): Promise<{ request: DesktopObserveRequest; revision: string } | undefined> {
  const gateway = ctx.deps.userDevices;
  const owner = ctx.source.userComputerOwner;
  if (!owner || !gateway?.observeGrantRevision) return;
  const target = requestedComputer(args);
  if (target.error) return;
  const connected =
    !target.computerId || checkPlatform
      ? await connectedUserComputer(ctx, target.computerId)
      : undefined;
  if (connected && "error" in connected) throw new DesktopObservationRefusal(LOOKUP_FAILED);
  if (connected && checkPlatform) {
    const reason = userComputerMismatch(USER_COMPUTER_OBSERVE_TOOL, connected.device);
    if (reason) throw new DesktopObservationRefusal(reason);
  }
  const computerId = target.computerId ?? connected?.device.deviceId;
  if (!computerId) return;
  const revision = await gateway.observeGrantRevision(owner, computerId);
  if (!revision) return;
  const request = { computerId, ...observationInput(args) };
  if (!request.app)
    throw new DesktopObservationRefusal("app must name an app on the user's computer.");
  if (!desktopObserveRequest.safeParse(request).success)
    throw new DesktopObservationRefusal(
      "The user's computer did not finish: Local computer request is invalid",
    );
  return { request, revision };
}

export async function userComputerObserve(ctx: RunContext, call: ToolCall) {
  const invocation = call.desktopObservation;
  if (!invocation)
    return userComputerScreen(ctx, call, {
      method: "screenObserve",
      ...observationInput(call.args),
    });
  const { scope, id, deadline } = invocation;
  const { prisma, userDevices } = ctx.deps;
  const { computerId, ...input } = scope.request;
  const connected = await connectedUserComputer(ctx, computerId);
  const unavailable = !connected
    ? TARGET_UNAVAILABLE
    : "error" in connected
      ? connected.error
      : userComputerMismatch(call.name, connected.device);
  ctx.context.signal.throwIfAborted();
  if (unavailable) {
    const result = { error: unavailable };
    if (await refuseQueuedDesktopObserveInvocation(prisma, scope, id, result)) return result;
  }
  if (unavailable || !userDevices || !(await claimDesktopObserveInvocation(prisma, scope, id))) {
    const effect = await prisma.externalEffect.findUnique({ where: { id: scope.effectId } });
    return effect?.result ?? uncertainEffectResult(call.name, call.args);
  }
  const signal = AbortSignal.any([
    ctx.context.signal,
    AbortSignal.timeout(Math.max(0, deadline.getTime() - Date.now())),
  ]);
  try {
    const value = await lastValue(
      userDevices.request<unknown>(
        scope.userId,
        {
          method: "screenObserve",
          invocationId: id,
          ...input,
          botId: ctx.bot.id,
          runId: scope.runId,
        },
        signal,
        computerId,
      ),
    );
    signal.throwIfAborted();
    const result = screenToolResult(ctx, hostScreenObservation.parse(value), "observed");
    if (await completeDesktopObserveInvocation(prisma, scope, id, result.details)) return result;
  } catch (error) {
    if (error instanceof DesktopHostResponseError && !signal.aborted) {
      const result = screenFailure(ctx, error);
      if (await completeDesktopObserveInvocation(prisma, scope, id, result)) return result;
    }
  }
  // Submission could have started/opened the app. Never substitute another capture on recovery.
  const uncertain = await settleUncertainEffect(prisma, scope.effectId, call.name, call.args);
  ctx.context.signal.throwIfAborted();
  return uncertain;
}

export function userComputerAct(ctx: RunContext, call: ToolCall) {
  const actions = screenActions.safeParse(call.args.actions);
  if (!actions.success) {
    const issue = actions.error.issues[0];
    const where = issue?.path.length ? `actions.${issue.path.join(".")}: ` : "actions: ";
    return call.finish({ error: `${where}${issue?.message ?? "invalid"}` });
  }
  return userComputerScreen(ctx, call, {
    method: "screenAct",
    app: userComputerAppName(call.args.app),
    actions: actions.data,
  });
}

type ScreenRequest =
  | { method: "screenObserve"; app: string; query?: string }
  | { method: "screenAct"; app: string; actions: HostScreenAction[] };

/** The device gets the app name the approval card showed, never the raw argument. */
async function userComputerScreen(ctx: RunContext, call: ToolCall, request: ScreenRequest) {
  if (!request.app) return call.finish({ error: "app must name an app on the user's computer." });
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
  if (
    request.method === "screenObserve" &&
    (await devices.observeGrantRevision?.(owner, deviceId))
  ) {
    // A legacy default can change while the approval is on screen. It cannot confer a device grant.
    return call.finish({ error: "The selected computer changed. Request a new observation." });
  }
  try {
    const value = await lastValue(
      devices.request<HostScreenObservation | HostScreenActResult>(
        owner,
        { ...request, botId: ctx.bot.id, runId: ctx.runId },
        signal,
        deviceId,
      ),
    );
    if (request.method === "screenObserve")
      return call.finish(screenToolResult(ctx, value as HostScreenObservation, "observed"));
    const acted = value as HostScreenActResult;
    const total = request.actions.length;
    const note = `completed ${acted.completed} of ${total} action${total === 1 ? "" : "s"}${
      acted.error ? `; stopped: ${redactSecrets(acted.error, ctx.secrets)}` : ""
    }`;
    return call.finish(
      acted.observation
        ? screenToolResult(ctx, acted.observation, note)
        : { completed: acted.completed, ...(acted.error ? { error: note } : {}) },
    );
  } catch (error) {
    if (signal.aborted) throw error;
    return call.finish(screenFailure(ctx, error));
  }
}

function screenFailure(ctx: RunContext, error: unknown) {
  const reason = redactSecrets(
    error instanceof Error ? error.message : "screen control failed",
    ctx.secrets,
  );
  return { error: `The user's computer did not finish: ${reason}` };
}

/** Only the window's name and size are stored; the rows and screenshot reach the model alone. */
function screenToolResult(
  ctx: RunContext,
  observation: HostScreenObservation,
  note: string,
): AgentToolExecutionResult {
  const image = ctx.computer.acceptsImages ? observation.image : undefined;
  const details = {
    app: observation.app,
    ...(observation.title ? { title: redactSecrets(observation.title, ctx.secrets) } : {}),
    ...(image ? { width: image.width, height: image.height } : {}),
  };
  return {
    kind: "agent_tool_result",
    content: [
      {
        type: "text",
        text: `${note}\n${JSON.stringify(details)}\n${redactSecrets(observation.tree, ctx.secrets)}`,
      },
      ...(image ? [{ type: "image" as const, data: image.data, mimeType: image.mimeType }] : []),
    ],
    details,
  };
}
