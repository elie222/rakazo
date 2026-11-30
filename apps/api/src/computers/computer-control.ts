import { randomUUID } from "node:crypto";
import { ORPCError } from "@orpc/server";
import type { AdapterContext } from "@rakazo/adapter-kit";
import type { ComputerExecutionLease } from "@rakazo/adapters";
import {
  acquireComputerExecutionLease,
  anotherPersonHoldsControl,
  ComputerBusyError,
  clearInactiveUserComputerControl,
  controlLeaseExpiresAt,
  enqueueTakeoverContinuation,
  expireComputerControl,
  hasActiveComputerControl,
  holdsUserControl,
  isSandboxGoneError,
  releaseComputerControlLease,
  releaseComputerExecutionLease,
  replaceComputer,
  sandboxKindCapabilities,
  scheduleComputerControlExpiry,
  scheduleComputerSleep,
  screenLeaseIdForRun,
} from "@rakazo/adapters";
import type { Actor, ComputerControlMode, ComputerStatus } from "@rakazo/contracts";
import { ACTIVE_RUN_STATUSES, SHARED_CONTROL_ACTIVE_MS } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { createRepos, IsolationError, recordComputerRunEnd, spaceIsShared } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { RouterDeps } from "../router.js";
import { computerContext } from "../routes/shared.js";
import { resolveComputerWork, toComputerStatus } from "./computer-status.js";

/** What changing who controls a screen needs. */
type ControlDeps = Pick<RouterDeps, "prisma" | "events" | "jobs" | "sandbox">;

const BOOT_LEASE_RETRY_MS = 250;
const BOOT_LEASE_ATTEMPTS = 20;

/**
 * A run lets go of its computer in its executor's finally, a moment after the run ends. A boot
 * sent as the run finishes waits that moment out instead of being refused as busy.
 */
export async function acquireBootLease(
  prisma: PrismaClient,
  input: { computerId: string; runId: string; botId: string },
): Promise<ComputerExecutionLease | null> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await acquireComputerExecutionLease(prisma, input);
    } catch (error) {
      if (!(error instanceof ComputerBusyError) || attempt >= BOOT_LEASE_ATTEMPTS) throw error;
      if (!(await leaseHeldByFinishedRun(prisma, input))) throw error;
      await new Promise((resolve) => setTimeout(resolve, BOOT_LEASE_RETRY_MS));
    }
  }
}

async function leaseHeldByFinishedRun(
  prisma: PrismaClient,
  input: { computerId: string; botId: string },
): Promise<boolean> {
  const lease = await prisma.computerExecutionLease.findUnique({
    where: { computerId_botId: { computerId: input.computerId, botId: input.botId } },
    select: { runId: true, expiresAt: true },
  });
  if (!lease || lease.expiresAt.getTime() <= Date.now()) return false;
  const run = await prisma.run.findUnique({ where: { id: lease.runId }, select: { status: true } });
  return Boolean(run && !(ACTIVE_RUN_STATUSES as readonly string[]).includes(run.status));
}

export async function computerStatus(
  deps: RouterDeps,
  actor: Actor,
  botId: string,
): Promise<ComputerStatus> {
  const repos = createRepos(deps.prisma);
  let bot = await repos.getBot(actor, botId);
  if (await expireStaleComputerControl(deps, bot.computer)) {
    bot = await repos.getBot(actor, botId);
  }
  const [work, shared] = await Promise.all([
    resolveComputerWork(deps.prisma, {
      computerId: bot.computer?.id,
      botId,
      botName: bot.name,
    }),
    spaceIsShared(deps.prisma, actor.spaceId),
  ]);
  return toComputerStatus(botId, bot.computer, work, shared, actor.userId);
}

/** Whether this person holds this bot's user control, so they may drive its screen. */
export function holdsComputerControl(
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
  const waiting = await waitingTakeoverRun(deps, actor.spaceId, botId, runId);
  if (!waiting) return null;
  // Anyone in the Space can take the screen, so holding it never answers for someone else.
  if (waiting.userId !== actor.userId) {
    throw new ORPCError("CONFLICT", { message: "The bot is waiting for someone else" });
  }
  // Hand back before answering, so a failed hand back leaves the request for a retry.
  const bot = await createRepos(deps.prisma).getBot(actor, botId);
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

/** The run of this bot that asked a person for help on its screen and still waits. */
export async function waitingTakeoverRun(
  deps: RouterDeps,
  spaceId: string,
  botId: string,
  runId?: string,
) {
  return deps.prisma.run.findFirst({
    where: { spaceId, botId, status: "waiting_takeover", ...(runId ? { id: runId } : {}) },
    orderBy: { createdAt: "desc" },
    select: { id: true, userId: true },
  });
}

export async function runComputerReplace(
  deps: RouterDeps,
  context: { actor: Actor },
  botId: string,
  mode: "recover" | "reset" | "update",
  operationId: string,
): Promise<ComputerStatus> {
  const repos = createRepos(deps.prisma);
  const bot = await repos.getBot(context.actor, botId);
  if (!bot.computer) throw new IsolationError();
  // Stopping, resetting or updating would end someone else's control of the screen.
  assertNotAnotherPersonsControl(bot.computer, context.actor);
  if (mode === "update" && !sandboxKindCapabilities(bot.computer.kind).inPlaceUpdate) {
    throw new ORPCError("BAD_REQUEST", {
      message: "Computer update is not available on this device",
    });
  }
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
        ...computerContext(context.actor, bot.id, operationId),
        screenLeaseId: screenLeaseIdForRun(lease, manualRunId),
      },
      "none",
      undefined,
      { handBackIdleTakeover: true },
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

/**
 * The provider killed this sandbox (idle timeout) while the row still says running. Clear the
 * dead ref so the UI offers a boot instead of 500ing, and rethrow anything else. Leave any
 * active control lease alone: expireComputerControl owns that release (provider screen-control,
 * events, takeover continuation).
 */
export async function clearGoneSandbox(
  deps: RouterDeps,
  computer: { id: string; providerRef: string | null; runningSince?: Date | null },
  error: unknown,
): Promise<null> {
  if (!isSandboxGoneError(error)) throw error;
  getLogger().warn(`computer ${computer.id} sandbox ${computer.providerRef} is gone`, { error });
  const cleared = await deps.prisma.computer.updateMany({
    where: { id: computer.id, providerRef: computer.providerRef },
    data: { state: "stopped", providerRef: null },
  });
  if (cleared.count === 1) await recordComputerRunEnd(deps.prisma, computer, "gone");
  return null;
}

export async function keepComputerAwake(deps: RouterDeps, computerId: string) {
  await deps.prisma.computer.updateMany({
    where: { id: computerId, state: "running" },
    data: { updatedAt: new Date() },
  });
  scheduleComputerSleep(deps.jobs, computerId);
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
 * heartbeat renews. "shared" (side panel lab) lets the bot keep working between their input;
 * exclusive control always wins: it upgrades a shared lease in place and is never downgraded.
 */
export async function takeComputerControl(
  deps: ControlDeps,
  actor: Actor,
  botId: string,
  mode: ComputerControlMode = "exclusive",
): Promise<{ leaseId: string; expiresAt: string; mode: ComputerControlMode }> {
  const repos = createRepos(deps.prisma);
  let bot = await repos.getBot(actor, botId);
  if (!bot.computer?.providerRef || bot.computer.state !== "running") {
    throw new ORPCError("BAD_REQUEST", { message: "computer must be running" });
  }
  assertNotAnotherPersonsControl(bot.computer, actor);
  if (holdsComputerControl(bot.computer, bot.id, actor)) {
    const kept = await keepHeldControl(
      deps,
      bot.computer.id,
      bot.computer.controlLeaseId!,
      mode,
      bot.computer.controlMode,
    );
    if (kept) return kept;
    // The lease lapsed or was handed back meanwhile: take control afresh.
    bot = await repos.getBot(actor, botId);
    if (!bot.computer) throw new IsolationError();
  }
  // A shared request never ends a live lease: an open side panel for one bot must not end this
  // person's takeover or teaching on another bot's screen of the same computer, whatever a stale
  // page believes about who holds it.
  if (mode === "shared" && hasActiveComputerControl(bot.computer)) {
    throw new ORPCError("CONFLICT", { message: "Computer is busy" });
  }
  // This person's control of another bot's screen on a shared computer ends first.
  if (hasActiveComputerControl(bot.computer) && bot.computer.controlBotId) {
    await releaseComputerControl(deps, actor, bot.computer, bot.computer.controlBotId);
  } else if (bot.computer.controlLeaseId) {
    await expireComputerControl(deps, bot.computer.id, bot.computer.controlLeaseId);
  }
  bot = await repos.getBot(actor, botId);
  if (!bot.computer?.providerRef || bot.computer.state !== "running") {
    throw new ORPCError("BAD_REQUEST", { message: "computer must be running" });
  }
  const computerId = bot.computer.id;
  const leaseId = randomUUID();
  const expiresAt = controlLeaseExpiresAt();
  // Granted at once: a bot action already running may finish, since it was based on what the
  // screen showed before this person did anything, but every action after this is refused. A
  // shared lease refuses nothing yet: the fence moves with the person's first input instead.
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
      controlMode: mode,
      controlActiveUntil: null,
      ...(mode === "exclusive" ? { controlFence: { increment: 1 } } : {}),
    },
  });
  if (granted.count !== 1) {
    const current = await deps.prisma.computer.findUniqueOrThrow({ where: { id: computerId } });
    // A second Take control from the holder, such as a double tap, keeps their lease.
    if (holdsComputerControl(current, bot.id, actor)) {
      const kept = await keepHeldControl(
        deps,
        computerId,
        current.controlLeaseId!,
        mode,
        current.controlMode,
      );
      if (kept) return kept;
    }
    assertNotAnotherPersonsControl(current, actor);
    throw new ORPCError("CONFLICT", { message: "Computer is busy" });
  }
  try {
    await scheduleComputerControlExpiry(deps.jobs, computerId, leaseId, expiresAt);
  } catch (error) {
    await deps.prisma.computer.updateMany({
      where: { id: computerId, controlLeaseId: leaseId },
      data: {
        controlHolder: "none",
        controlLeaseId: null,
        controlUserId: null,
        controlLeaseExpiresAt: null,
        controlBotId: null,
        controlMode: "exclusive",
        controlActiveUntil: null,
      },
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
  return { leaseId, expiresAt: expiresAt.toISOString(), mode };
}

/**
 * Take control as the person's screen asked. Exclusive (Take control, teaching, a bot's request
 * for help) goes ahead as always. Shared belongs to the side panel lab, and only to a Space of
 * one: an open panel holds the screen, which would keep other members from taking it. A refused
 * shared request leaves the panel watch-only; it is never turned into exclusive control.
 */
export async function takeRequestedComputerControl(
  deps: ControlDeps,
  actor: Actor,
  botId: string,
  mode: ComputerControlMode | undefined,
  labOn: () => Promise<boolean>,
): Promise<{ leaseId: string; expiresAt: string; mode: ComputerControlMode }> {
  if (mode !== "shared") return takeComputerControl(deps, actor, botId);
  if (!(await labOn()) || (await spaceIsShared(deps.prisma, actor.spaceId))) {
    throw new ORPCError("CONFLICT", { message: "Shared control is not available here" });
  }
  return takeComputerControl(deps, actor, botId, "shared");
}

/**
 * Renew the lease this person already holds. Asking for exclusive control upgrades a shared lease
 * in place (the same lease, so their screen keeps its input) and moves the fence like a new
 * takeover; asking for shared never downgrades exclusive control.
 */
async function keepHeldControl(
  deps: ControlDeps,
  computerId: string,
  leaseId: string,
  mode: ComputerControlMode,
  heldMode: string | null | undefined,
): Promise<{ leaseId: string; expiresAt: string; mode: ComputerControlMode } | null> {
  const expiresAt = controlLeaseExpiresAt();
  // Without the lab nothing is ever shared, and an exclusive lease renews exactly as it always has.
  if (heldMode !== "shared") {
    if (!(await renewComputerControl(deps, computerId, leaseId, expiresAt))) return null;
    return { leaseId, expiresAt: expiresAt.toISOString(), mode: "exclusive" };
  }
  if (mode === "exclusive") {
    const upgraded = await deps.prisma.computer.updateMany({
      where: {
        id: computerId,
        controlHolder: "user",
        controlLeaseId: leaseId,
        controlMode: "shared",
        controlLeaseExpiresAt: { gt: new Date() },
      },
      data: {
        controlMode: "exclusive",
        controlActiveUntil: null,
        controlLeaseExpiresAt: expiresAt,
        controlFence: { increment: 1 },
      },
    });
    if (upgraded.count === 1) {
      return { leaseId, expiresAt: expiresAt.toISOString(), mode: "exclusive" };
    }
  }
  if (!(await renewComputerControl(deps, computerId, leaseId, expiresAt))) return null;
  const current = await deps.prisma.computer.findUnique({
    where: { id: computerId },
    select: { controlMode: true },
  });
  return {
    leaseId,
    expiresAt: expiresAt.toISOString(),
    mode: current?.controlMode === "shared" ? "shared" : "exclusive",
  };
}

/**
 * Side panel lab: the holder of a shared lease just used the screen. The bot's next screen action
 * waits until SHARED_CONTROL_ACTIVE_MS after the last report, measured by this server alone. The
 * first report after a quiet spell moves the fence, so the bot looks at the screen again before
 * acting on it. Exclusive control is left as it is: the bot already waits for it.
 */
export async function reportComputerActivity(
  deps: Pick<ControlDeps, "prisma">,
  actor: Actor,
  botId: string,
  now = new Date(),
): Promise<{ activeUntil: Date }> {
  const bot = await createRepos(deps.prisma).getBot(actor, botId);
  const computer = bot.computer;
  if (!computer || !holdsComputerControl(computer, bot.id, actor) || !computer.controlLeaseId) {
    throw new ORPCError("CONFLICT", { message: "You don't hold this screen" });
  }
  const activeUntil = new Date(now.getTime() + SHARED_CONTROL_ACTIVE_MS);
  const where = {
    id: computer.id,
    controlHolder: "user",
    controlLeaseId: computer.controlLeaseId,
    controlMode: "shared",
    controlLeaseExpiresAt: { gt: now },
  };
  // A quiet screen becomes active: move the fence with it, in the same write.
  const started = await deps.prisma.computer.updateMany({
    where: { ...where, OR: [{ controlActiveUntil: null }, { controlActiveUntil: { lte: now } }] },
    data: { controlActiveUntil: activeUntil, controlFence: { increment: 1 } },
  });
  if (started.count === 0) {
    await deps.prisma.computer.updateMany({ where, data: { controlActiveUntil: activeUntil } });
  }
  return { activeUntil };
}
