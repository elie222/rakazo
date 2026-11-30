import path from "node:path";
import type { AgentToolExecutionResult, ProcessEvent } from "@rakazo/adapter-kit";
import type { ApprovalMode } from "@rakazo/core";
import { redactSecrets, repeatsDeniedAction } from "@rakazo/core";
import { toolEffectIdempotencyKey } from "@rakazo/core/node/approval-effect-key";
import { sandboxCommandTimeoutMs } from "@rakazo/core/node/sandbox-command";
import { bestEffort, getLogger } from "@rakazo/logging";
import { z } from "zod";
import { resolveDuplicateEffectGate } from "../../approvals/approval-effect.js";
import { HOST_COMPUTER_DEVICE_ID } from "../../computers/host/host-computer-device.js";
import type { HostComputerEnvironment } from "../../computers/host/host-computer-protocol.js";
import { nativeShellCommandArgv } from "../../computers/host/native-shell.js";
import {
  ALL_USER_COMPUTER_TOOLS,
  hasScreenControl,
  USER_COMPUTER_ACT_TOOL,
  USER_COMPUTER_LIST_TOOL,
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
import { HOST_SCREEN_MAX_ACTIONS, hostScreenAction } from "../../computers/screens/host-screen.js";
import { USE_TOOL } from "../../tools/builtin.tool-definition.js";
import type { RunContext } from "../assembly/run-context.js";
import { isRunTaintedBeyondOwnComputer } from "../assembly/run-context.js";
import { restoreTurnCheckpoint, resumingTurnCheckpointCalls } from "../turn/turn-checkpoint.js";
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

/** Which tools the owner's paired computers could offer a run once one of them is back. */
export interface PairedUserComputers {
  /** One of them runs commands. The desktop app's own computer offers only its screen. */
  shell: boolean;
  /** One of them has a screen a model can work. */
  screen: boolean;
}

/** Read from every computer the owner paired, connected or not. */
export function pairedUserComputers(
  computers: readonly { deviceId: string; platform?: string }[],
): PairedUserComputers {
  return {
    shell: computers.some((computer) => computer.deviceId !== HOST_COMPUTER_DEVICE_ID),
    // This computer's platform is read from the desktop app, so while the app does not answer
    // its screen may come back (see withHostComputerScreen), and a call on it waits. A known
    // platform follows hasScreenControl, the same check that decides which tools are offered.
    screen: computers.some(
      (computer) => computer.platform === undefined || hasScreenControl(computer.platform),
    ),
  };
}

/**
 * Tools on the owner's computer that no attempt of the run's setup will offer, though the routine
 * may still use the computer: the bot's settings turn a tool off, or none of the paired computers
 * can run it. A computer that is only offline is not among them: it offers the tool once it is
 * back, so a call on it can wait. `paired` is undefined when the run may reach no computer of the
 * owner's.
 */
export function goneUserComputerTools(options: {
  offered: readonly string[];
  disabled: ReadonlySet<string>;
  paired: PairedUserComputers | undefined;
}): ReadonlySet<string> {
  const { paired } = options;
  // Whether a paired computer could offer the tool once it is back. The screen tools need a
  // screen and the shell needs commands. The list needs either, as the attempt offers it with a
  // computer that runs commands or one that has a screen.
  const comesBack = (name: string): boolean => {
    if (!paired || options.disabled.has(name)) return false;
    if (name === USER_COMPUTER_LIST_TOOL) return paired.shell || paired.screen;
    return USER_COMPUTER_SCREEN_TOOLS.has(name) ? paired.screen : paired.shell;
  };
  const offered = new Set(options.offered);
  return new Set(
    [...ALL_USER_COMPUTER_TOOLS].filter((name) => !offered.has(name) && !comesBack(name)),
  );
}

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
  /** Whether a routine run may use the owner's computer in this attempt (see loadRunRecords). */
  mayUseOwnerComputer: boolean;
}): string | undefined {
  if (input.messagingChannelRun || input.runUserId !== input.botUserId) return undefined;
  const allowed =
    input.trigger === "routine"
      ? input.mayUseOwnerComputer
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
 * Whether the owner already denied this tool in the run. The gate answers with that denial before
 * it says the computer that is connected now cannot run the call.
 */
export async function savedUserComputerDenial(ctx: RunContext, kind: string): Promise<boolean> {
  const denied = await ctx.deps.prisma.externalEffect.findMany({
    where: { runId: ctx.runId, status: "denied", kind },
    select: { request: true, result: true },
  });
  // A stored refusal carries a result, so only a real denial matches. An expired card carries a
  // result too, and a later call of the same action may ask again (see savedUserComputerCallOutcome).
  return repeatsDeniedAction({
    toolName: kind,
    args: {},
    denied: denied.flatMap((effect) => (effect.result == null ? [effect.request] : [])),
  });
}

/**
 * The outcome already stored for the exact call a saved turn replays. An expired approval is a
 * denial that carries a result, so it is not a standing denial. Only this call, matched by the
 * id the saved turn waits on, is answered from that result.
 */
export async function savedUserComputerCallOutcome(
  ctx: RunContext,
  kind: string,
  args: Record<string, unknown>,
  executionId: string,
): Promise<unknown | undefined> {
  const pending = ctx.state.effects.restoredPending;
  if (pending?.executionId !== executionId) return undefined;
  const fingerprint = toolEffectIdempotencyKey(ctx.runId, kind, args);
  if (pending.fingerprint !== fingerprint) return undefined;
  const effect = await ctx.deps.prisma.externalEffect.findUnique({
    where: {
      idempotencyKey: toolEffectIdempotencyKey(ctx.runId, kind, args, pending.occurrence),
    },
  });
  if (!effect || effect.runId !== ctx.runId || effect.kind !== kind || effect.result == null)
    return undefined;
  const gate = resolveDuplicateEffectGate(effect, kind);
  return gate.action === "return" ? gate.result : undefined;
}

/** A call as the tool it runs: a use_tool call stands for the tool it names. */
function userComputerCall(call: { id: string; name: string; arguments: Record<string, unknown> }): {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
} {
  const inner = call.arguments.arguments;
  if (call.name === USE_TOOL && inner && typeof inner === "object")
    return {
      id: call.id,
      name: String(call.arguments.name),
      arguments: inner as Record<string, unknown>,
    };
  return call;
}

/**
 * Calls that wait when the paired computers cannot be listed. A call resumes only when its target
 * is verified online: the computer it names, or the default one when it names none. One that
 * cannot be checked stays waiting, so an approval for it is not spent on an error.
 */
async function callsWaitingOnUnverifiedComputer(
  devices: UserDeviceGateway,
  owner: string,
  calls: readonly { id: string; name: string; arguments: Record<string, unknown> }[],
): Promise<Set<string>> {
  const waiting = new Set<string>();
  for (const call of calls) {
    if (!USER_COMPUTER_TOOLS.has(call.name)) continue;
    const target = requestedComputer(call.arguments);
    if (target.error) continue;
    const online = await bestEffort(
      "check the paused call's computer",
      devices.connected(owner, target.computerId),
    );
    if (!online) waiting.add(call.id);
  }
  return waiting;
}

/**
 * A paused turn's calls whose paired computer is offline now, so restoring it waits as it would
 * for a tool not offered. An id that is not paired is left to the call. A list that cannot be
 * read waits unless the call's own target is verified online.
 */
export async function offlineUserComputerCalls(
  devices: UserDeviceGateway,
  owner: string,
  calls: readonly { id: string; name: string; arguments: Record<string, unknown> }[],
): Promise<Set<string>> {
  const offline = new Set<string>();
  // Screen tools are deferred, so the model reaches them through use_tool.
  const unwrapped = calls.map(userComputerCall);
  if (!unwrapped.some((call) => USER_COMPUTER_TOOLS.has(call.name))) return offline;
  const computers = await bestEffort("list the paused call's computers", devices.list(owner));
  if (!computers) return callsWaitingOnUnverifiedComputer(devices, owner, unwrapped);
  if (!computers.length) return offline;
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

/**
 * The computer a paused call names, when that computer is online. Read when the list of computers
 * cannot be read: the default computer is not this one, and its screen or shell decides whether
 * the saved call's tool is offered. An offline computer, or one that cannot be checked, is omitted.
 */
export async function onlineNamedPausedComputer(
  devices: UserDeviceGateway,
  owner: string,
  turnCheckpoint: string,
  model: { provider: string; id: string },
): Promise<UserDevice | undefined> {
  let pending: { name: string; arguments: Record<string, unknown> } | undefined;
  try {
    const saved = restoreTurnCheckpoint(turnCheckpoint, model);
    const call = resumingTurnCheckpointCalls(saved).find(
      (entry) => entry.id === saved.pendingToolCallId,
    );
    pending = call ? userComputerCall(call) : undefined;
  } catch (error) {
    getLogger().warn("run.turn_checkpoint_unreadable", { error });
    return undefined;
  }
  if (!pending || !USER_COMPUTER_TOOLS.has(pending.name)) return undefined;
  const target = requestedComputer(pending.arguments);
  if (!target.computerId || target.error) return undefined;
  const device = await bestEffort(
    "check the paused call's computer",
    devices.connected(owner, target.computerId),
  );
  return device ?? undefined;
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

export function userComputerObserve(ctx: RunContext, call: ToolCall) {
  const query = typeof call.args.query === "string" ? call.args.query.trim() : "";
  return userComputerScreen(ctx, call, {
    method: "screenObserve",
    app: userComputerAppName(call.args.app),
    ...(query ? { query } : {}),
  });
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
    const reason = redactSecrets(
      error instanceof Error ? error.message : "screen control failed",
      ctx.secrets,
    );
    return call.finish({ error: `The user's computer did not finish: ${reason}` });
  }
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
