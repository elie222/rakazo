import type { AgentToolExecutionResult, ProcessEvent } from "@rakazo/adapter-kit";
import { desktopInvocationEffectKind } from "@rakazo/contracts/user-devices";
import type { ApprovalMode } from "@rakazo/core";
import { redactSecrets } from "@rakazo/core";
import { sandboxCommandTimeoutMs } from "@rakazo/core/node/sandbox-command";
import { bestEffort, getLogger } from "@rakazo/logging";
import { z } from "zod";
import {
  desktopApprovalComputer,
  desktopWriteApprovalDetail,
  MAX_APPROVAL_DETAIL_LENGTH,
} from "../../approvals/approval-ask.js";
import { settleUncertainEffect, uncertainEffectResult } from "../../approvals/approval-effect.js";
import type { HostComputerEnvironment } from "../../computers/host/host-computer-protocol.js";
import { nativeShellCommandArgv, userComputerCwd } from "../../computers/host/native-shell.js";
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
import type { DesktopAction } from "../../devices/execution/desktop-observe-grant.js";
import { DESKTOP_WRITE_UNGRANTED_REVISION } from "../../devices/execution/desktop-observe-grant.js";
import {
  claimDesktopInvocation,
  completeDesktopInvocation,
  desktopActRequest,
  desktopObserveRequest,
  desktopShellRequest,
  refuseQueuedDesktopInvocation,
} from "../../devices/execution/desktop-observe-invocation.js";
import {
  DesktopDispatchRefusal,
  DesktopHostResponseError,
} from "../../devices/transport/desktop-forwarding.js";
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
  userComputerCwd,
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
 * only in the user's own runs (see userComputerOwner). Only legacy effects carry this approval
 * across devices. A shared observation stays with its device and grant. Removing all paired computers
 * ends legacy approval. Screen control is approved per app. A routine runs unattended, so once it has read
 * outside content, such as a fetched page, every call asks again whatever the mode or earlier
 * approvals. The owner's own computer output does not count, so a routine can take several steps.
 */
export async function userComputerGate(
  ctx: RunContext,
  blocked: boolean,
  name: string,
  args: Record<string, unknown>,
  mode: ApprovalMode,
  observeRevision?: string,
): Promise<"deny" | "allow" | "ask"> {
  if (blocked) return "deny";
  if (ctx.run.trigger === "routine" && (await isRunTaintedBeyondOwnComputer(ctx))) return "ask";
  // Pairing the desktop was the owner's consent; Never ask does not ask again.
  if (mode === "never") return "allow";
  const { deps, run } = ctx;
  const pairedSince = await deps.userDevices?.pairedSince(run.userId);
  if (!pairedSince) return "ask";
  const computerId = args.computerId;
  if (observeRevision && (name !== USER_COMPUTER_OBSERVE_TOOL || typeof computerId !== "string"))
    return "ask";
  const where = {
    desktopActionGrantRevision: null,
    desktopObserveGrantRevision: observeRevision ?? null,
    ...(observeRevision && typeof computerId === "string"
      ? { request: { path: ["computerId"], equals: computerId } }
      : {}),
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
      where: {
        ...where,
        kind: observeRevision
          ? desktopInvocationEffectKind(USER_COMPUTER_OBSERVE_TOOL)
          : { in: [...USER_COMPUTER_SCREEN_TOOLS] },
      },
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

const shellEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("stdout"), data: z.string() }),
  z.object({ type: z.literal("stderr"), data: z.string() }),
  z.object({ type: z.literal("exit"), code: z.number().int() }),
]);

export async function userComputerShell(ctx: RunContext, call: ToolCall) {
  const delivery = await desktopDelivery(ctx, call);
  if ("stopped" in delivery) return delivery.stopped;
  const {
    connected: { owner, devices, device },
    signal,
  } = delivery;
  const deviceId = device.deviceId;
  const { bot, runId } = ctx;
  const invocation = call.desktopInvocation;
  const original = invocation?.scope.request;
  if (original && !("command" in original)) throw new Error("Invalid saved shell request");
  const approvedShell = original && {
    command: original.command,
    ...(original.cwd !== undefined && { cwd: original.cwd }),
    timeoutMs: original.timeoutMs,
  };
  const command = approvedShell?.command ?? String(call.args.command ?? "");
  // A setup failure before execute, or an explicit rejection before the native claim, is definitive.
  let beforeExecute = true;
  let refused = false;
  async function* checkedEvents(events: AsyncIterable<ProcessEvent>): AsyncIterable<ProcessEvent> {
    try {
      for await (const value of events) {
        const event = shellEvent.parse(value);
        yield event;
        if (event.type === "exit") return;
      }
      throw new Error("The computer disconnected before reporting a command exit.");
    } catch (error) {
      refused =
        error instanceof DesktopDispatchRefusal || error instanceof DesktopHostResponseError;
      throw error;
    }
  }
  try {
    // Keep the legacy provision and environment checks on the same selected device.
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
    const nativeCommand = {
      argv: nativeShellCommandArgv(command, environment),
      cwd: userComputerCwd(environment, approvedShell ? approvedShell.cwd : call.args.cwd),
      timeoutMs: approvedShell?.timeoutMs ?? sandboxCommandTimeoutMs(),
    };
    beforeExecute = false;
    const events = devices.request<ProcessEvent>(
      owner,
      {
        method: "execute",
        botId: bot.id,
        runId,
        command: nativeCommand,
        ...(invocation && approvedShell && { invocationId: invocation.id, approvedShell }),
      },
      signal,
      deviceId,
    );
    const observed = await observeShellCommand(invocation ? checkedEvents(events) : events, {
      secrets: ctx.secrets,
    });
    if (observed.completion) void observed.completion.catch(() => undefined);
    const result = observed.completion
      ? { ...observed.result, notice: SHELL_STILL_RUNNING_NOTICE }
      : observed.result;
    if (invocation) {
      signal.throwIfAborted();
      if (
        await completeDesktopInvocation(ctx.deps.prisma, invocation.scope, invocation.id, result)
      ) {
        if (observed.completion) call.observer?.onShellStillRunning?.(observed.completion);
        return result;
      }
    } else {
      const returned = await call.finish(result);
      if (observed.completion && isRunningShellCommand(returned))
        call.observer?.onShellStillRunning?.(observed.completion);
      return returned;
    }
  } catch (error) {
    const reason = redactSecrets(
      error instanceof Error ? error.message : "command failed",
      ctx.secrets,
    );
    const result = { error: `The user's computer did not finish the command: ${reason}` };
    if (!invocation) {
      if (signal.aborted) throw error;
      return call.finish(result);
    }
    if (
      (beforeExecute || refused) &&
      !signal.aborted &&
      (await completeDesktopInvocation(ctx.deps.prisma, invocation.scope, invocation.id, result))
    )
      return result;
  }
  const uncertain = await settleUncertainEffect(
    ctx.deps.prisma,
    invocation!.scope.effectId,
    call.name,
    call.args,
  );
  ctx.context.signal.throwIfAborted();
  return uncertain;
}

const screenActions = z.array(hostScreenAction).min(1).max(HOST_SCREEN_MAX_ACTIONS);

function observationInput(args: Record<string, unknown>) {
  const query = typeof args.query === "string" ? args.query.trim() : "";
  return {
    app: userComputerAppName(args.app),
    ...(query ? { query } : {}),
  };
}

const DESKTOP_DIRECT_CHAT_REQUIRED =
  "This computer only accepts actions approved in a direct chat.";

export class DesktopActionRefusal extends Error {
  static fromRecording(error: unknown, action: DesktopAction | undefined) {
    if (error instanceof DesktopActionRefusal) return error;
    // Enrollment can win the route lock after the gateway selects a legacy device.
    if (
      (action === USER_COMPUTER_ACT_TOOL || action === USER_COMPUTER_SHELL_TOOL) &&
      error instanceof Error &&
      error.message.includes("Enrolled desktop action requires an explicitly bound invocation")
    )
      return new DesktopActionRefusal(DESKTOP_DIRECT_CHAT_REQUIRED);
    throw error;
  }
}

function directDesktopChat(ctx: RunContext) {
  return (
    Boolean(ctx.source.userComputerOwner) &&
    !ctx.thread.groupId &&
    !ctx.run.routineId &&
    !ctx.run.delegatedFromRunId &&
    (ctx.run.trigger === "user" || ctx.run.trigger === "follow_up")
  );
}

const DESKTOP_APPROVAL_TOO_LONG =
  "This action is too long to display for approval. Split it into shorter steps.";

/** Resolve the saved target again when presenting a card, including after a rename or disconnect. */
export async function desktopWriteCard(
  ctx: RunContext,
  args: Record<string, unknown>,
): Promise<{ detail: string } | { error: string }> {
  const owner = ctx.source.userComputerOwner;
  const gateway = ctx.deps.userDevices;
  const computers =
    owner && gateway
      ? await bestEffort("list the owner's paired computers for approval", gateway.list(owner))
      : undefined;
  const computer = computers && desktopApprovalComputer(computers, args.computerId, ctx.secrets);
  if (!computer)
    return {
      error:
        "Could not identify the selected computer for approval. Check your paired computers and try again.",
    };
  const detail = desktopWriteApprovalDetail(args, ctx.secrets, computer);
  return detail.length <= MAX_APPROVAL_DETAIL_LENGTH
    ? { detail }
    : { error: DESKTOP_APPROVAL_TOO_LONG };
}

/** Freeze the paired computer and the normalized inputs before displaying this effect's card. */
export async function enrolledDesktopAction(
  ctx: RunContext,
  action: DesktopAction,
  args: Record<string, unknown>,
  checkPlatform: boolean,
): Promise<{ request: Record<string, unknown>; revision?: string } | undefined> {
  const gateway = ctx.deps.userDevices;
  const owner = ctx.source.userComputerOwner;
  if (!owner || !gateway?.desktopGrantRevision) return;
  const target = requestedComputer(args);
  if (target.error) return;
  const connected =
    !target.computerId || checkPlatform
      ? await connectedUserComputer(ctx, target.computerId)
      : undefined;
  if (connected && "error" in connected) throw new DesktopActionRefusal(LOOKUP_FAILED);
  if (connected && checkPlatform) {
    const reason = userComputerMismatch(action, connected.device);
    if (reason) throw new DesktopActionRefusal(reason);
  }
  const computerId = target.computerId ?? connected?.device.deviceId;
  if (!computerId) {
    if (action !== USER_COMPUTER_OBSERVE_TOOL && (await gateway.hasVerifiedWriter?.(owner)))
      throw new DesktopActionRefusal(USER_COMPUTER_UNAVAILABLE);
    return;
  }
  const revision = await gateway.desktopGrantRevision(owner, computerId, action);
  if (!revision) {
    // Once the owner has a verified writer, an unaddressed legacy effect no longer identifies
    // a safe destination. Keep the old device selected for this call, including on replay.
    if (
      !target.computerId &&
      action !== USER_COMPUTER_OBSERVE_TOOL &&
      (await gateway.hasVerifiedWriter?.(owner))
    )
      return { request: { ...args, computerId } };
    return;
  }
  if (action !== USER_COMPUTER_OBSERVE_TOOL && !directDesktopChat(ctx))
    throw new DesktopActionRefusal(DESKTOP_DIRECT_CHAT_REQUIRED);
  if (revision === DESKTOP_WRITE_UNGRANTED_REVISION)
    throw new DesktopActionRefusal("This computer has not granted access for this action.");
  const app = userComputerAppName(args.app);
  if (action !== USER_COMPUTER_SHELL_TOOL && !app)
    throw new DesktopActionRefusal("app must name an app on the user's computer.");
  const input =
    action === USER_COMPUTER_OBSERVE_TOOL
      ? desktopObserveRequest.safeParse({ computerId, ...observationInput(args) })
      : action === USER_COMPUTER_ACT_TOOL
        ? desktopActRequest.safeParse({ computerId, app, actions: args.actions })
        : desktopShellRequest.safeParse({
            computerId,
            command: String(args.command ?? ""),
            ...(typeof args.cwd === "string" && args.cwd.trim() ? { cwd: args.cwd.trim() } : {}),
            timeoutMs: sandboxCommandTimeoutMs(),
          });
  if (!input.success)
    throw new DesktopActionRefusal(
      "The user's computer did not finish: Local computer request is invalid",
    );
  if (
    action !== USER_COMPUTER_OBSERVE_TOOL &&
    desktopWriteApprovalDetail(input.data, ctx.secrets).length > MAX_APPROVAL_DETAIL_LENGTH
  )
    throw new DesktopActionRefusal(DESKTOP_APPROVAL_TOO_LONG);
  return { request: input.data, revision };
}

export function userComputerObserve(ctx: RunContext, call: ToolCall) {
  return userComputerScreen(ctx, call, { method: "screenObserve", ...observationInput(call.args) });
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

/** A receipt can veto this one send. Recovery never calls the Desktop runner. */
async function desktopDelivery(ctx: RunContext, call: ToolCall) {
  const target = requestedComputer(call.args);
  const invocation = call.desktopInvocation;
  const { prisma } = ctx.deps;
  if (target.error) return { stopped: await call.finish({ error: target.error }) };
  const connected = await connectedUserComputer(ctx, target.computerId);
  const unavailable = !connected
    ? target.computerId
      ? TARGET_UNAVAILABLE
      : USER_COMPUTER_UNAVAILABLE
    : "error" in connected
      ? connected.error
      : userComputerMismatch(call.name, connected.device);
  const signal = ctx.context.signal;
  signal.throwIfAborted();
  if (!connected || "error" in connected || unavailable) {
    const result = { error: unavailable ?? TARGET_UNAVAILABLE };
    if (!invocation) return { stopped: await call.finish(result) };
    if (await refuseQueuedDesktopInvocation(prisma, invocation.scope, invocation.id, result))
      return { stopped: result };
  } else if (!invocation) {
    const action =
      call.name === USER_COMPUTER_OBSERVE_TOOL
        ? USER_COMPUTER_OBSERVE_TOOL
        : call.name === USER_COMPUTER_ACT_TOOL
          ? USER_COMPUTER_ACT_TOOL
          : USER_COMPUTER_SHELL_TOOL;
    if (
      action &&
      (await connected.devices.desktopGrantRevision?.(
        connected.owner,
        connected.device.deviceId,
        action,
      ))
    )
      return {
        stopped: await call.finish({
          error:
            action === USER_COMPUTER_OBSERVE_TOOL
              ? "The selected computer changed. Request a new observation."
              : DESKTOP_DIRECT_CHAT_REQUIRED,
        }),
      };
    return { connected, signal };
  } else if (await claimDesktopInvocation(prisma, invocation.scope, invocation.id)) {
    return {
      connected,
      signal: AbortSignal.any([
        signal,
        AbortSignal.timeout(Math.max(0, invocation.deadline.getTime() - Date.now())),
      ]),
    };
  }
  const prior = await prisma.externalEffect.findUnique({
    where: { id: invocation!.scope.effectId },
  });
  return { stopped: prior?.result ?? uncertainEffectResult(call.name, call.args) };
}

const actReply = z.object({
  completed: z.number().int().nonnegative(),
  error: z.string().optional(),
  observation: hostScreenObservation.optional(),
});

function actResult(ctx: RunContext, acted: HostScreenActResult, total: number) {
  const note = `completed ${acted.completed} of ${total} action${total === 1 ? "" : "s"}${acted.error ? `; stopped: ${redactSecrets(acted.error, ctx.secrets)}` : ""}`;
  return acted.observation
    ? screenToolResult(ctx, acted.observation, note)
    : { completed: acted.completed, ...(acted.error ? { error: note } : {}) };
}

/** The same runner, selected computer, and live result are used on both protocol versions. */
async function userComputerScreen(ctx: RunContext, call: ToolCall, request: ScreenRequest) {
  if (!request.app) return call.finish({ error: "app must name an app on the user's computer." });
  const delivery = await desktopDelivery(ctx, call);
  if ("stopped" in delivery) return delivery.stopped;
  const {
    connected: { owner, devices, device },
    signal,
  } = delivery;
  const invocation = call.desktopInvocation;
  try {
    const value = await lastValue(
      devices.request<HostScreenObservation | HostScreenActResult>(
        owner,
        {
          ...request,
          botId: ctx.bot.id,
          runId: ctx.runId,
          ...(invocation && { invocationId: invocation.id }),
        },
        signal,
        device.deviceId,
      ),
    );
    signal.throwIfAborted();
    const result =
      request.method === "screenObserve"
        ? screenToolResult(
            ctx,
            invocation ? hostScreenObservation.parse(value) : (value as HostScreenObservation),
            "observed",
          )
        : actResult(
            ctx,
            invocation
              ? actReply
                  .extend({ completed: actReply.shape.completed.max(request.actions.length) })
                  .parse(value)
              : (value as HostScreenActResult),
            request.actions.length,
          );
    if (!invocation) return call.finish(result);
    if (
      await completeDesktopInvocation(
        ctx.deps.prisma,
        invocation.scope,
        invocation.id,
        "details" in result ? result.details : result,
      )
    )
      return result;
  } catch (error) {
    if (!invocation) {
      if (signal.aborted) throw error;
      return call.finish(screenFailure(ctx, error));
    }
    if (
      (error instanceof DesktopHostResponseError || error instanceof DesktopDispatchRefusal) &&
      !signal.aborted
    ) {
      const result = screenFailure(ctx, error);
      if (await completeDesktopInvocation(ctx.deps.prisma, invocation.scope, invocation.id, result))
        return result;
    }
  }
  const uncertain = await settleUncertainEffect(
    ctx.deps.prisma,
    invocation!.scope.effectId,
    call.name,
    call.args,
  );
  ctx.context.signal.throwIfAborted();
  return uncertain;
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
