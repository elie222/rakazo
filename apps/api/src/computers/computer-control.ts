import { randomUUID } from "node:crypto";
import { ORPCError } from "@orpc/server";
import type { AdapterContext } from "@rakazo/adapter-kit";
import type { ComputerExecutionLease } from "@rakazo/adapters";
import {
  acquireComputerExecutionLease,
  anotherPersonHoldsControl,
  botForMember,
  ComputerBusyError,
  clearInactiveUserComputerControl,
  controlLeaseExpiresAt,
  endTeachingWithLease,
  enqueueTakeoverContinuation,
  expireComputerControl,
  hasActiveComputerControl,
  hasComputerRepairConflict,
  holdsUserControl,
  isSandboxGoneError,
  isSandboxPausedError,
  memberComputerFor,
  needsOriginalDisk,
  RemoteDiskAgentHomeStore,
  recoverAbandonedBoot,
  releaseComputerControlLease,
  releaseComputerExecutionLease,
  replaceComputer,
  revokeOnResume,
  sandboxAllowanceUsedUp,
  sandboxKindCapabilities,
  scheduleComputerControlExpiry,
  scheduleComputerSleep,
  scheduleHoldRenewal,
  screenLeaseIdForRun,
  signalComputerStop,
  toComputerRef,
} from "@rakazo/adapters";
import type { Actor, AwakeHours, ComputerStatus } from "@rakazo/contracts";
import { COMPUTER_CONTROL_ALREADY_HELD } from "@rakazo/contracts";
import {
  ACTIVE_RUN_STATUSES,
  abortableDelay,
  ClientError,
  computerUsingRuns,
  controlAfterPause,
  pollUntil,
  RELEASED_CONTROL,
  stoppedComputer,
  WakeLatch,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  assertCanChangeBot,
  computerLeaseTopic,
  createRepos,
  IsolationError,
  isSpaceOwner,
  localComputerMemoryChargeGb,
  PrivateChatComputerOffError,
  recordComputerRunEnd,
  runsOnComputer,
  spaceIsShared,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { RouterDeps } from "../router.js";
import { computerContext } from "../routes/shared.js";
import { resolveComputerWork, toComputerStatus } from "./computer-status.js";

/** What changing who controls a screen needs. */
type ControlDeps = Pick<RouterDeps, "prisma" | "events" | "jobs" | "sandbox">;

const BOOT_LEASE_RETRY_MS = 250;
const BOOT_LEASE_ATTEMPTS = 20;

/** The lease a boot works under, and whether the boot took it and so lets it go afterwards. */
interface BootLease {
  lease: ComputerExecutionLease | null;
  owned: boolean;
}

/**
 * A run lets go of its computer in its executor's finally, a moment after the run ends. A boot
 * sent as the run finishes waits that moment out instead of being refused as busy.
 */
export async function acquireBootLease(
  { prisma, realtime }: Pick<RouterDeps, "prisma" | "realtime">,
  input: { computerId: string; runId: string; botId: string; signal?: AbortSignal },
): Promise<BootLease | "joined"> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return { lease: await acquireComputerExecutionLease(prisma, input), owned: true };
    } catch (error) {
      if (!(error instanceof ComputerBusyError) || attempt >= BOOT_LEASE_ATTEMPTS) throw error;
      const holder = await liveBotLeaseHolder(prisma, input);
      if (holder?.status === "manual_boot") {
        if (!input.runId.startsWith("boot:")) throw error;
        return waitForManualBoot(prisma, holder.lease, realtime, input.signal);
      }
      // The bot's own run keeps this lease while it waits for someone to take control, so the
      // person waking the computer to answer it boots under that lease and leaves it to the run.
      if (holder?.status === "waiting_takeover") return { lease: holder.lease, owned: false };
      if (!holder || (ACTIVE_RUN_STATUSES as readonly string[]).includes(holder.status))
        throw error;
      await abortableDelay(BOOT_LEASE_RETRY_MS, input.signal);
      input.signal?.throwIfAborted();
    }
  }
}

function readBootLease(prisma: PrismaClient, input: { computerId: string; botId: string }) {
  return prisma.computerExecutionLease.findUnique({
    where: { computerId_botId: { computerId: input.computerId, botId: input.botId } },
    select: { runId: true, fence: true, expiresAt: true },
  });
}

async function waitForManualBoot(
  prisma: PrismaClient,
  holder: ComputerExecutionLease,
  realtime: RouterDeps["realtime"],
  signal?: AbortSignal,
) {
  const wake = new WakeLatch();
  // Subscribe before re-reading the lease so a release during setup cannot be missed.
  const unsubscribe = await bestEffort(
    "watch manual computer wake",
    realtime?.subscribe(computerLeaseTopic(holder.computerId), () => wake.wake()),
  );
  try {
    // Only an explicit release of this exact lease counts. Never take over a stalled wake.
    return await pollUntil(
      async () => {
        signal?.throwIfAborted();
        const current = await readBootLease(prisma, holder);
        if (current?.runId !== holder.runId || current.fence !== holder.fence)
          throw new ComputerBusyError();
        if (current.expiresAt.getTime() === 0) return "joined" as const;
        if (current.expiresAt.getTime() <= Date.now()) throw new ComputerBusyError();
        return undefined;
      },
      {
        signal,
        wake,
        intervalMs: unsubscribe && realtime?.describe().capabilities.distributed ? 5000 : 1000,
        timeoutMs: 30000,
        onTimeout: () => {
          throw new ComputerBusyError();
        },
      },
    );
  } finally {
    if (unsubscribe) await bestEffort("stop watching manual computer wake", unsubscribe());
  }
}

export async function liveBotLeaseHolder(
  prisma: PrismaClient,
  input: { computerId: string; botId: string },
): Promise<{ lease: ComputerExecutionLease; status: string } | null> {
  const lease = await readBootLease(prisma, input);
  if (!lease || lease.expiresAt.getTime() <= Date.now()) return null;
  const run = lease.runId.startsWith("boot:")
    ? { status: "manual_boot" }
    : await prisma.run.findUnique({
        where: { id: lease.runId, botId: input.botId },
        select: { status: true },
      });
  if (!run) return null;
  return {
    lease: {
      computerId: input.computerId,
      botId: input.botId,
      runId: lease.runId,
      fence: lease.fence,
    },
    status: run.status,
  };
}

/**
 * The bot with the computer this person uses with it: on a private bot, their own, which nobody
 * else reaches. `create` makes it on their first use; until then it is null.
 */
export async function getComputerBot(
  deps: Pick<RouterDeps, "prisma">,
  actor: Actor,
  botId: string,
  options: { create?: boolean } = {},
) {
  const bot = await createRepos(deps.prisma).getBot(actor, botId);
  return memberComputerFor(deps.prisma, bot, actor.userId, options);
}

/**
 * Keeps a legacy running local VM's provider-rounded charge on its suspending claim, so a failed
 * or interrupted stop that ends in error or quarantine still reserves its memory.
 */
export function legacyLocalMemoryClaim(
  deps: Pick<RouterDeps, "sandbox">,
  computer: { state: string; kind: string; localMemoryGb: number | null },
): { localMemoryGb?: number } {
  if (
    computer.state !== "running" ||
    computer.localMemoryGb != null ||
    !sandboxKindCapabilities(computer.kind).localResources
  )
    return {};
  return {
    localMemoryGb: localComputerMemoryChargeGb(
      null,
      deps.sandbox.describe?.("primary").capabilities?.localSizing?.memoryGb,
    ),
  };
}

export async function computerStatus(
  deps: RouterDeps,
  actor: Actor,
  botId: string,
): Promise<ComputerStatus> {
  const linked = await createRepos(deps.prisma).getBot(actor, botId);
  let computerOff = false;
  let bot = await memberComputerFor(deps.prisma, linked, actor.userId).catch((error: unknown) => {
    if (!(error instanceof PrivateChatComputerOffError)) throw error;
    computerOff = true;
    return { ...linked, computer: null };
  });
  if (await expireStaleComputerControl(deps, bot.computer)) {
    bot = await getComputerBot(deps, actor, botId);
  }
  if (await recoverAbandonedBoot(deps, bot.computer)) {
    bot = await getComputerBot(deps, actor, botId);
  }
  // A member's computer that their first use has not made yet starts like the bot's own.
  const computer =
    bot.computer ??
    (!computerOff &&
      linked.computer && {
        kind: linked.computer.kind,
        state: "stopped",
        scope: "member",
        controlHolder: "none",
        homeRevision: "empty",
      });
  const [work, shared, repairWork] = await Promise.all([
    resolveComputerWork(deps.prisma, {
      computer: bot.computer,
      botId,
      botName: bot.name,
    }),
    computer?.scope !== "member" && spaceIsShared(deps.prisma, actor.spaceId),
    bot.computer &&
      hasComputerRepairConflict(
        deps.prisma,
        bot.computer.id,
        botId,
        sandboxKindCapabilities(bot.computer.kind).inPlaceUpdate,
      ),
  ]);
  const status = toComputerStatus(botId, computer, work, shared, actor.userId);
  if (
    bot.computer?.state === "running" &&
    bot.computer.providerRef &&
    !bot.computer.maintenanceId &&
    !status.controlledByOther &&
    deps.sandbox.billsWhileRunning?.(bot.computer)
  ) {
    const until = bot.computer.awakeUntil;
    status.awakeUntil = until && until.getTime() > Date.now() ? until.toISOString() : null;
  }
  const otherBotControls = status.controlHolder === "user" && status.controlBotId !== botId;
  const revokePending =
    bot.computer?.controlLeaseId &&
    status.controlHolder !== "user" &&
    !revokeOnResume(bot.computer);
  return {
    ...status,
    ...(repairWork || otherBotControls || revokePending ? { repairBlocked: true } : {}),
    canErase: await canEraseComputer(deps.prisma, actor, bot),
    canControl: await mayChangeComputer(deps.prisma, actor, bot),
  };
}

/** Only a Space owner may erase a Team Computer. */
async function canEraseComputer(
  prisma: PrismaClient,
  actor: Actor,
  bot: Awaited<ReturnType<typeof getComputerBot>>,
): Promise<boolean> {
  const { computer } = bot;
  // Without a machine to replace, sign-ins and files outside the bot's folder would remain.
  if (!computer || !sandboxKindCapabilities(computer.kind).inPlaceUpdate) return false;
  return mayChangeComputer(prisma, actor, bot);
}

/**
 * Whether this person may drive a computer's screen or terminal, reset or erase it, or restore an
 * earlier version. A Team Computer holds every bot's files and sign-ins, so only a Space owner may.
 */
export async function mayChangeComputer(
  prisma: PrismaClient,
  actor: Actor,
  bot: Awaited<ReturnType<typeof getComputerBot>>,
): Promise<boolean> {
  const { computer } = bot;
  if (!computer) return false;
  if (computer.scope === "team") return isSpaceOwner(prisma, actor);
  // A member's computer for a private bot is their own, whoever may edit the bot.
  if (computer.scope === "member") return true;
  try {
    await assertCanChangeBot(prisma, actor, bot);
    return true;
  } catch (error) {
    if (error instanceof ClientError) return false;
    throw error;
  }
}

/** Whether this person holds this bot's user control, so they may drive its screen. */
function holdsComputerControl(
  computer: Parameters<typeof hasActiveComputerControl>[0] & {
    controlBotId: string | null;
    controlUserId: string | null;
    userId?: string;
  },
  botId: string,
  actor: Actor,
): boolean {
  return (
    hasActiveComputerControl(computer) &&
    computer.controlBotId === botId &&
    holdsUserControl(computer, actor.userId)
  );
}

export class ComputerControlEndedError extends ClientError {
  constructor() {
    super("CONFLICT", "Computer control ended.");
  }
}

class ComputerControlHeldError extends ClientError {
  constructor() {
    super("CONFLICT", "You already control this computer.", COMPUTER_CONTROL_ALREADY_HELD);
  }
}

function holdsExpectedComputerControl(
  computer: Parameters<typeof holdsComputerControl>[0] | null | undefined,
  botId: string,
  actor: Actor,
  expectedLeaseId?: string,
): boolean {
  const holder = Boolean(computer && holdsComputerControl(computer, botId, actor));
  if (expectedLeaseId && (!holder || computer?.controlLeaseId !== expectedLeaseId))
    throw new ComputerControlEndedError();
  return holder;
}

/** Members share a Space's computers, but only the person holding control can keep or end it. */
export function assertNotAnotherPersonsControl(
  computer: Parameters<typeof anotherPersonHoldsControl>[0],
  actor: Actor,
): void {
  if (anotherPersonHoldsControl(computer, actor.userId)) {
    throw new ORPCError("CONFLICT", { message: "Someone else is using this computer" });
  }
}

/** Hand back this person's control of the bot's screen. Resolves true when it ended a lease. */
export async function releaseComputerControl(
  deps: ControlDeps,
  actor: Actor,
  computer: NonNullable<Awaited<ReturnType<ReturnType<typeof createRepos>["getBot"]>>["computer"]>,
  botId: string,
  reason: "released" | "done" | "skipped" = "released",
  expectedLeaseId?: string,
): Promise<boolean> {
  const leaseId = computer.controlLeaseId;
  if (computer.controlHolder !== "user" || !leaseId || computer.controlBotId !== botId) {
    return false;
  }
  if (expectedLeaseId !== undefined && expectedLeaseId !== leaseId) return false;
  if (!holdsUserControl(computer, actor.userId)) return false;
  const released = await releaseComputerControlLease(
    deps,
    computer,
    botId,
    leaseId,
    computerContext(actor, botId, "screen.release"),
    reason,
  );
  if (released) scheduleComputerSleep(deps.jobs, computer.id);
  return released;
}

/**
 * Whether this person holds this bot's control and may still drive the computer. A lease taken
 * before they lost the right ends here.
 */
export async function holdsControlWithRight(
  deps: ControlDeps,
  actor: Actor,
  bot: Awaited<ReturnType<typeof getComputerBot>>,
  expectedLeaseId?: string,
): Promise<boolean> {
  const { computer } = bot;
  if (!computer || !holdsExpectedComputerControl(computer, bot.id, actor, expectedLeaseId))
    return false;
  if (await mayChangeComputer(deps.prisma, actor, bot)) return true;
  await releaseComputerControl(deps, actor, computer, bot.id);
  if (expectedLeaseId) throw new ComputerControlEndedError();
  return false;
}

/**
 * Answer a bot's request for help on its screen (Done or Skip), ending this person's control
 * first. Only the person it asked answers. Resolves the answered run.
 */
export async function answerComputerRequest(
  deps: RouterDeps,
  actor: Actor,
  botId: string,
  reason: "done" | "skipped",
  runId?: string,
): Promise<string | null> {
  // Only an answer this person may give ends control; any other reply, or a refused one, leaves
  // it alone.
  // A read, so a reply in a group never makes the sender a private chat with one of its bots.
  const bot = await botForMember(deps.prisma, botId, actor.userId);
  if (!bot || bot.spaceId !== actor.spaceId || bot.archivedAt) return null;
  const waiting = await waitingTakeoverRun(deps, actor.spaceId, botId, bot.computer, runId);
  if (!waiting) return null;
  // Anyone in the Space can take the screen, so holding it never answers for someone else.
  if (waiting.userId !== actor.userId) {
    throw new ORPCError("CONFLICT", { message: "The bot is waiting for someone else" });
  }
  // Hand back before answering, so a failed hand back leaves the request for a retry.
  if (bot.computer) await releaseComputerControl(deps, actor, bot.computer, botId, reason);
  const answered = await deps.events.answerTakeoverRequest({
    spaceId: actor.spaceId,
    botId,
    runId: waiting.id,
    reason,
  });
  if (!answered) return null;
  await enqueueTakeoverContinuation(deps.jobs, waiting.id);
  return waiting.id;
}

/** Keep this lease while its page checks in. Resolves whether it was still live to keep. */
export async function renewComputerControl(
  deps: ControlDeps,
  computerId: string,
  leaseId: string,
  expiresAt: Date,
): Promise<boolean> {
  const renewed = await deps.prisma.computer.updateMany({
    where: {
      id: computerId,
      controlHolder: "user",
      controlLeaseId: leaseId,
      // A lapsed lease is being revoked; only a live one is renewed.
      controlLeaseExpiresAt: { gt: new Date() },
    },
    data: { controlLeaseExpiresAt: expiresAt },
  });
  return renewed.count === 1;
}

/**
 * The run of this bot that asked a person for help on this computer and still waits. Each member
 * of a private bot has their own computer, so each may have a run waiting.
 */
export async function waitingTakeoverRun(
  deps: RouterDeps,
  spaceId: string,
  botId: string,
  computer: Parameters<typeof runsOnComputer>[0] | null,
  runId?: string,
) {
  if (!computer) return null;
  return deps.prisma.run.findFirst({
    where: {
      spaceId,
      botId,
      status: "waiting_takeover",
      AND: [runsOnComputer(computer)],
      ...(runId ? { id: runId } : {}),
    },
    orderBy: { createdAt: "desc" },
    select: { id: true, userId: true },
  });
}

export function assertComputerRepairTarget(computerId: string, expectedComputerId?: string) {
  if (expectedComputerId && expectedComputerId !== computerId)
    throw new ClientError(
      "CONFLICT",
      "The computer changed. Check its status before trying again.",
    );
}

export async function runComputerReplace(
  deps: RouterDeps,
  context: { actor: Actor },
  mode: "recover" | "reset" | "update" | "erase",
  { botId, expectedComputerId }: { botId: string; expectedComputerId?: string },
): Promise<ComputerStatus> {
  const bot = await getComputerBot(deps, context.actor, botId);
  if (!bot.computer) throw new IsolationError();
  assertComputerRepairTarget(bot.computer.id, expectedComputerId);
  // Stopping, resetting or updating would end someone else's control of the screen.
  assertNotAnotherPersonsControl(bot.computer, context.actor);
  if (mode === "update" && !sandboxKindCapabilities(bot.computer.kind).inPlaceUpdate) {
    throw new ORPCError("BAD_REQUEST", {
      message: "Computer update is not available on this device",
    });
  }
  if (mode === "erase" && !(await canEraseComputer(deps.prisma, context.actor, bot)))
    throw new ClientError("FORBIDDEN", "You can't erase this computer.");
  if (mode === "reset" && !(await mayChangeComputer(deps.prisma, context.actor, bot)))
    throw new ClientError("FORBIDDEN", "You can't restore this computer.");
  const manualRunId = `${mode}:${randomUUID()}`;
  const lease = await acquireComputerExecutionLease(deps.prisma, {
    computerId: bot.computer.id,
    runId: manualRunId,
    botId: bot.id,
  });
  try {
    await replaceComputer(
      deps,
      bot.computer.id,
      mode,
      {
        ...computerContext(context.actor, bot.id, mode),
        screenLeaseId: screenLeaseIdForRun(lease, manualRunId),
      },
      "none",
      undefined,
      { handBackIdleTakeover: true, requireAssignedBot: Boolean(expectedComputerId) },
    );
    scheduleComputerSleep(deps.jobs, bot.computer.id);
  } finally {
    await releaseComputerExecutionLease(deps.prisma, lease);
  }
  return computerStatus(deps, context.actor, botId);
}

export async function expireStaleComputerControl(
  deps: RouterDeps,
  computer:
    | (NonNullable<Parameters<typeof hasActiveComputerControl>[0]> & {
        id: string;
        controlHolder?: string;
      })
    | null
    | undefined,
): Promise<boolean> {
  if (!computer || hasActiveComputerControl(computer)) return false;
  if (computer.controlHolder !== "user") {
    // Holder "none" with a surviving lease id is a revoke that failed mid-expiry;
    // retry it so the row does not sit busy forever.
    if (computer.controlLeaseId) {
      await expireStaleLease(deps, computer.id, computer.controlLeaseId);
      return true;
    }
    return false;
  }
  const leaseId = computer.controlLeaseId;
  // Keep a failed revoke's lease id so reconciliation can retry provider shutdown.
  if (leaseId) {
    await expireStaleLease(deps, computer.id, leaseId);
    return true;
  }
  return clearInactiveUserComputerControl(deps.prisma, computer.id);
}

/**
 * The read that found the stale lease still answers, and every later read retries it, so a failure
 * here is a warning. The lease's expiry job reports a failure that is not a provider outage.
 */
async function expireStaleLease(deps: RouterDeps, computerId: string, leaseId: string) {
  try {
    await expireComputerControl(deps, computerId, leaseId);
  } catch (error) {
    getLogger().warn("stale computer control expiry failed", {
      "computer.id": computerId,
      "control.lease.id": leaseId,
      error,
    });
  }
}

export async function computerScreenContext(
  prisma: PrismaClient,
  actor: Actor,
  computerId: string,
  botId: string,
  operationId: string,
): Promise<AdapterContext> {
  const context = computerContext(actor, botId, operationId);
  const lease = await prisma.computerExecutionLease.findUnique({
    where: { computerId_botId: { computerId, botId } },
    select: { runId: true, fence: true, expiresAt: true },
  });
  if (!lease || lease.expiresAt.getTime() <= Date.now()) return context;
  return { ...context, screenLeaseId: screenLeaseIdForRun(lease, lease.runId) };
}

/** A paused guest retains its disk and spent lease until resume can finish teardown. */
export async function recordUnavailableSandbox(
  deps: RouterDeps,
  computer: Parameters<typeof needsOriginalDisk>[0] & {
    id: string;
    homeKey: string;
    state: string;
    screenGeneration: number;
    runningSince?: Date | null;
    spaceId: string;
    controlLeaseId: string | null;
    updatedAt: Date;
  },
  error: unknown,
): Promise<"recorded" | "stale"> {
  if (isSandboxPausedError(error)) {
    if (computer.state !== "running") return "stale";
    // A mounted guest must keep its credentials until it can flush.
    const token =
      deps.home instanceof RemoteDiskAgentHomeStore
        ? (await deps.home.loadDisk(computer.homeKey))?.mountTokenId
        : null;
    const paused = await deps.prisma.computer.updateMany({
      where: {
        id: computer.id,
        providerRef: computer.providerRef,
        kind: computer.kind,
        state: "running",
        screenGeneration: computer.screenGeneration,
        maintenanceId: null,
        // Mount registration preserves the lifecycle stamp.
        homeDiskMountTokenId: token ?? null,
        controlLeaseId: computer.controlLeaseId,
        updatedAt: computer.updatedAt,
      },
      // The token sweep excludes retained guests. Resume can reuse the mount and flush it.
      data: {
        state: "suspended",
        runningSince: null,
        ...controlAfterPause(computer.controlLeaseId),
      },
    });
    if (!paused.count) return "stale";
    await signalComputerStop(deps.events, computer);
    await recordComputerRunEnd(deps.prisma, computer, "gone");
    await endTeachingWithLease(deps, computer.spaceId, computer.controlLeaseId);
    return "recorded";
  }
  if (!isSandboxGoneError(error)) throw error;
  if (computer.state !== "running") return "stale";
  getLogger().warn(`computer ${computer.id} sandbox ${computer.providerRef} is gone`, { error });
  // Fence on state and screenGeneration so a stale answer cannot cancel a booting start
  // or clear a running replacement that reused the same providerRef.
  const cleared = await deps.prisma.computer.updateMany({
    where: {
      id: computer.id,
      providerRef: computer.providerRef,
      kind: computer.kind,
      state: "running",
      screenGeneration: computer.screenGeneration,
      maintenanceId: null,
    },
    data: stoppedComputer({
      machine: await lostMachine(deps.prisma, computer),
      control: "keep",
    }),
  });
  if (!cleared.count) return "stale";
  await signalComputerStop(deps.events, computer);
  await recordComputerRunEnd(deps.prisma, computer, "gone");
  return "recorded";
}

export async function keepComputerAwake(deps: RouterDeps, computerId: string) {
  await deps.prisma.computer.updateMany({
    where: { id: computerId, state: "running" },
    data: { updatedAt: new Date() },
  });
  scheduleComputerSleep(deps.jobs, computerId);
}

/**
 * What to record for a machine its provider lost: the reference stays when its disk held the
 * only current copy. Reads the row again, because a save can be refused after `computer` was read.
 */
export async function lostMachine(
  prisma: PrismaClient,
  computer: Parameters<typeof needsOriginalDisk>[0] & { id: string },
): Promise<"kept" | "gone"> {
  const current = await prisma.computer.findUnique({ where: { id: computer.id } });
  return needsOriginalDisk(current ?? computer) ? "kept" : "gone";
}

export function withViewOnly(url: string, viewOnly: boolean) {
  try {
    const parsed = new URL(url);
    parsed.searchParams.set("view_only", viewOnly ? "true" : "false");
    return parsed.toString();
  } catch {
    const join = url.includes("?") ? "&" : "?";
    return `${url}${join}view_only=${viewOnly ? "true" : "false"}`;
  }
}

/**
 * Give this person control of the bot's screen: one holder per computer, and a lease their page's
 * heartbeat renews.
 */
export async function takeComputerControl(
  deps: ControlDeps,
  actor: Actor,
  botId: string,
  existingLease?: "reject" | "replace",
): Promise<{ leaseId: string; expiresAt: string }> {
  const assertCanTake = (computer: Parameters<typeof holdsComputerControl>[0]) => {
    if (
      existingLease === "reject" &&
      hasActiveComputerControl(computer) &&
      holdsUserControl(computer, actor.userId)
    ) {
      throw new ComputerControlHeldError();
    }
  };
  const renewHeldControl = async (computer: { id: string; controlLeaseId: string | null }) => {
    const leaseId = computer.controlLeaseId;
    const expiresAt = controlLeaseExpiresAt();
    if (!leaseId || !(await renewComputerControl(deps, computer.id, leaseId, expiresAt)))
      return null;
    return { leaseId, expiresAt: expiresAt.toISOString() };
  };
  // Judged on the computer each step acts on: the bot may move to another computer meanwhile.
  const assertMayDrive = async (current: Awaited<ReturnType<typeof getComputerBot>>) => {
    if (!(await mayChangeComputer(deps.prisma, actor, current)))
      throw new ClientError("FORBIDDEN", "You can't take control of this computer.");
  };
  let bot = await getComputerBot(deps, actor, botId);
  if (!bot.computer?.providerRef || bot.computer.state !== "running") {
    throw new ORPCError("BAD_REQUEST", { message: "computer must be running" });
  }
  await assertMayDrive(bot);
  assertNotAnotherPersonsControl(bot.computer, actor);
  assertCanTake(bot.computer);
  if (!existingLease && holdsComputerControl(bot.computer, bot.id, actor)) {
    const renewed = await renewHeldControl(bot.computer);
    if (renewed) return renewed;
    // The lease lapsed or was handed back meanwhile: take control afresh.
    bot = await getComputerBot(deps, actor, botId);
    if (!bot.computer) throw new IsolationError();
  }
  // This person's previous screen ends first when moving to another window or another bot.
  if (hasActiveComputerControl(bot.computer) && bot.computer.controlBotId) {
    await releaseComputerControl(deps, actor, bot.computer, bot.computer.controlBotId);
  } else if (bot.computer.controlLeaseId) {
    await expireComputerControl(deps, bot.computer.id, bot.computer.controlLeaseId);
  }
  bot = await getComputerBot(deps, actor, botId);
  if (!bot.computer?.providerRef || bot.computer.state !== "running") {
    throw new ORPCError("BAD_REQUEST", { message: "computer must be running" });
  }
  await assertMayDrive(bot);
  const computerId = bot.computer.id;
  const leaseId = randomUUID();
  const expiresAt = controlLeaseExpiresAt();
  // Granted at once: a bot action already running may finish, since it was based on what the
  // screen showed before this person did anything, but every action after this is refused.
  const granted = await deps.prisma.computer.updateMany({
    where: {
      id: computerId,
      state: "running",
      maintenanceId: null,
      controlHolder: { not: "user" },
      controlLeaseId: null,
    },
    data: {
      controlHolder: "user",
      controlLeaseId: leaseId,
      controlLeaseExpiresAt: expiresAt,
      controlBotId: bot.id,
      controlUserId: actor.userId,
      controlFence: { increment: 1 },
    },
  });
  if (granted.count !== 1) {
    const current = await deps.prisma.computer.findUniqueOrThrow({ where: { id: computerId } });
    // A second Take control from the holder, such as a double tap, keeps their lease.
    assertCanTake(current);
    if (!existingLease && holdsComputerControl(current, bot.id, actor)) {
      const renewed = await renewHeldControl(current);
      if (renewed) return renewed;
    }
    assertNotAnotherPersonsControl(current, actor);
    throw new ORPCError("CONFLICT", { message: "Computer is busy" });
  }
  try {
    await scheduleComputerControlExpiry(deps.jobs, computerId, leaseId, expiresAt);
  } catch (error) {
    await deps.prisma.computer.updateMany({
      where: { id: computerId, controlLeaseId: leaseId },
      data: RELEASED_CONTROL,
    });
    throw error;
  }
  if (bot.thread) {
    await deps.events.append({
      spaceId: actor.spaceId,
      threadId: bot.thread.id,
      botId: bot.id,
      type: "computer.takeover.granted",
      payload: { leaseId },
    });
  }
  scheduleComputerSleep(deps.jobs, computerId);
  return { leaseId, expiresAt: expiresAt.toISOString() };
}

export async function setComputerWake(
  deps: RouterDeps,
  actor: Actor,
  input: { botId: string; computerId: string; hours: AwakeHours },
) {
  const bot = await getComputerBot(deps, actor, input.botId);
  await assertCanChangeBot(deps.prisma, actor, bot);
  const { computer } = bot;
  if (!computer || computer.id !== input.computerId) throw new IsolationError();
  assertNotAnotherPersonsControl(computer, actor);
  if (!computer.providerRef || !deps.sandbox.billsWhileRunning?.(computer))
    throw new ClientError("BAD_REQUEST", "Timed wake is unavailable for this computer");
  if (input.hours && (await sandboxAllowanceUsedUp(deps, computer)))
    throw new ClientError("CONFLICT", "Computer allowance used up");
  const awakeUntil = input.hours ? new Date(Date.now() + input.hours * 3600000) : null;
  const changed = await deps.prisma.computer.updateMany({
    where: {
      id: computer.id,
      state: "running",
      maintenanceId: null,
      providerRef: computer.providerRef,
      runningSince: computer.runningSince,
      controlLeaseId: computer.controlLeaseId,
    },
    data: { awakeUntil },
  });
  if (!changed.count) throw new ClientError("CONFLICT", "Computer state changed");
  getLogger().info("computer.wake_preference", {
    "computer.id": computer.id,
    awakeUntil: awakeUntil?.toISOString() ?? null,
  });
  scheduleComputerSleep(deps.jobs, computer.id, awakeUntil ?? undefined);
  if (awakeUntil) {
    scheduleHoldRenewal(deps.jobs, computer.id, awakeUntil);
    await bestEffort(
      "extend requested computer wake",
      deps.sandbox.keepAlive?.(toComputerRef(computer)),
    );
  }
  await deps.events.publishSpaceChange?.(actor.spaceId, "computerUpdates");
  return computerStatus(deps, actor, input.botId);
}

/** The first active run of another bot using this computer, when there is one. */
export async function otherActiveRunOnComputer(
  prisma: PrismaClient,
  computerId: string,
  exceptBotId: string,
) {
  return prisma.run.findFirst({
    where: {
      botId: { not: exceptBotId },
      status: { in: [...ACTIVE_RUN_STATUSES] },
      bot: { computerId },
      // A private chat's run works on its member's own computer, never a shared one.
      thread: { memberUserId: null },
      ...computerUsingRuns(),
    },
    select: { id: true },
  });
}
