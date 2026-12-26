import { randomUUID } from "node:crypto";
import { ORPCError } from "@orpc/server";
import type {
  AdapterContext,
  AgentHomeStore,
  ComputerRef,
  SandboxProvider,
} from "@rakazo/adapter-kit";
import { computerControlExpireJobKey, SandboxFileTooLargeError } from "@rakazo/adapter-kit";
import {
  applyTeachingDesktopInput,
  ComputerBusyError,
  ComputerScreenUnavailableError,
  checkpointAndStopComputer,
  computerUpdateView,
  controlLeaseExpiresAt,
  diskUsedPercent,
  displayBotWorkspacePath,
  endTeachingWithLease,
  ensureComputerWorkspaceLayout,
  isSandboxGoneError,
  isSandboxPausedError,
  provisionComputer,
  queueComputerUpdate,
  rateLimitEnds,
  releaseComputerExecutionLease,
  resolveBotUploadPath,
  resolveBotWorkspaceCwd,
  resolveBotWorkspacePath,
  SandboxPausedError,
  sandboxKindCapabilities,
  scheduleComputerSleep,
  screenLeaseIdForRun,
  sleepDeferReason,
  toComputerRef,
  touchRunningComputer,
  unwrapObjectAgentHomeStore,
  WorkspacePathError,
  wakeableComputerRef,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import {
  attachmentMaxBytes,
  attachmentSizeLabel,
  ComputerCommandSchema,
  foldComputerCommands,
} from "@rakazo/contracts";
import { COMPUTER_SCREEN_PATH } from "@rakazo/contracts/content-security-policy";
import {
  ClientError,
  controlAfterPause,
  deadlineSignal,
  scrollDirection,
  stoppedComputer,
  withAbort,
} from "@rakazo/core";
import { addScreenProxyCapability } from "@rakazo/core/node/screen-capability";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  botEventsVisibleWhere,
  expireComputerExecutionLeases,
  IsolationError,
  isRecordNotFound,
  isSpaceOwner,
  parseComputerMode,
  recordComputerRunEnd,
  visibleBotWhere,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import {
  acquireBootLease,
  answerComputerRequest,
  assertComputerRepairTarget,
  assertNotAnotherPersonsControl,
  ComputerControlEndedError,
  ComputerControlForbiddenError,
  computerScreenContext,
  computerStatus,
  endControlWithoutRight,
  expireStaleComputerControl,
  getComputerBot,
  holdsComputerControl,
  holdsExpectedComputerControl,
  keepComputerAwake,
  lostMachine,
  mayChangeComputer,
  otherActiveRunOnComputer,
  recordUnavailableSandbox,
  releaseComputerControl,
  renewComputerControl,
  runComputerReplace,
  setComputerWake,
  takeComputerControl,
  waitingTakeoverRun,
  withViewOnly,
} from "../computers/computer-control.js";
import { restartComputer } from "../computers/computer-force-restart.js";
import { scrollPoint } from "../computers/computer-input.js";
import { hydrateComputerBrowserSync } from "./browser-sync.js";
import type { RouterContext } from "./context.js";
import { computerContext } from "./shared.js";

const MAX_COMPUTER_TEXT_FILE_BYTES = 2 * 1024 * 1024;

/** Each command writes a running and a done event, so this keeps about 100 commands. */
const COMPUTER_COMMAND_HISTORY_EVENTS = 200;

/**
 * The store that keeps earlier versions of this computer's home. A computer that works in a copy
 * on a host keeps its own files there, so restoring a stored version could not reach them.
 */
function versionedHomeStore(
  home: AgentHomeStore,
  computer: { kind: string; homeDiskId?: string | null },
) {
  if (computer.homeDiskId) return undefined;
  const objectStore = unwrapObjectAgentHomeStore(home);
  if (!objectStore) return undefined;
  if (sandboxKindCapabilities(computer.kind).storedHomeIsBackup) return undefined;
  return objectStore;
}

/** A path the caller typed that leaves the workspace is theirs to fix. */
function callerWorkspacePath(resolve: () => string): string {
  try {
    return resolve();
  } catch (error) {
    if (error instanceof WorkspacePathError) throw new ClientError("BAD_REQUEST", error.message);
    throw error;
  }
}

/** The server's file limit, lowered to what the computer's own transport can carry. */
function transferMaxBytes(deps: RouterContext["deps"], kind: string) {
  return Math.min(
    attachmentMaxBytes(deps.env),
    sandboxKindCapabilities(kind).maxFileBytes ?? Number.POSITIVE_INFINITY,
  );
}

/** Updates of the Space's computers, and of this person's own computers for private bots. */
async function updatesVisibleTo(
  prisma: PrismaClient,
  actor: Actor,
): Promise<{ computerWhere: Prisma.ComputerWhereInput; botVisibility: Prisma.BotWhereInput }> {
  const botVisibility = visibleBotWhere(actor.userId, await isSpaceOwner(prisma, actor));
  return {
    botVisibility,
    computerWhere: {
      OR: [
        { bots: { some: { archivedAt: null, ...botVisibility } } },
        {
          scope: "member",
          userId: actor.userId,
          memberBot: { archivedAt: null, ...botVisibility },
        },
      ],
    },
  };
}

export function computerRoutes(ctx: RouterContext) {
  const { deps, taughtSkills, authed } = ctx;
  // Routes that start or change the computer make a member's own on first use; reads do not.
  const computerBot = (actor: Actor, botId: string) =>
    getComputerBot(deps, actor, botId, { create: true });
  async function checkPause(ref: ComputerRef, context: AdapterContext) {
    if (!deps.sandbox.isStopped) return false;
    // Include provider routing and clients that ignore cancellation in the Start budget.
    const signal = deadlineSignal(15_000, context.signal);
    return bestEffort(
      "check for provider pause",
      withAbort(deps.sandbox.isStopped(ref, { ...context, signal }), signal),
    );
  }
  async function recordFailure(
    actor: Actor,
    botId: string,
    computer: NonNullable<Awaited<ReturnType<typeof computerBot>>["computer"]>,
    error: unknown,
  ) {
    const result = await recordUnavailableSandbox(deps, computer, error);
    if (result !== "stale" || !isSandboxPausedError(error)) return result;
    // A heartbeat can move updatedAt. Recheck the same guest once in case another Start won.
    const current = (await getComputerBot(deps, actor, botId)).computer;
    if (
      !current ||
      current.id !== computer.id ||
      current.state !== "running" ||
      !current.providerRef ||
      current.providerRef !== computer.providerRef ||
      current.kind !== computer.kind
    )
      return "stale";
    const ref = await wakeableComputerRef(deps.prisma, current);
    const paused = await checkPause(ref, computerContext(actor, botId, "boot"));
    return paused ? recordUnavailableSandbox(deps, current, error) : "stale";
  }
  /** Boots (or reuses) the bot's computer under a fresh manual boot lease. */
  async function bootNow(
    actor: Actor,
    bot: Awaited<ReturnType<typeof computerBot>>,
    operation: "boot" | "restart",
    signal?: AbortSignal,
  ) {
    if (!bot.computer) throw new IsolationError();
    const ctx = computerContext(actor, bot.id, "boot");
    const manualRunId = `${operation}:${randomUUID()}`;
    const acquired = await acquireBootLease(deps, {
      signal,
      computerId: bot.computer.id,
      runId: manualRunId,
      botId: bot.id,
    });
    const computerId = bot.computer.id;
    if (acquired === "joined") {
      const fresh = await getComputerBot(deps, actor, bot.id);
      if (
        fresh.computerSwitching ||
        fresh.computer?.id !== computerId ||
        fresh.computer.maintenanceId ||
        fresh.computer.state !== "running" ||
        !fresh.computer.providerRef
      )
        throw new ComputerBusyError();
      return computerStatus(deps, actor, bot.id);
    }
    const { lease, owned } = acquired;
    try {
      await getLogger().withContext({ reason: "manual" }, () =>
        provisionComputer(deps, computerId, {
          ...ctx,
          screenLeaseId: screenLeaseIdForRun(lease, manualRunId),
        }),
      );
      const freshComputer = (await getComputerBot(deps, actor, bot.id)).computer;
      if (freshComputer?.providerRef) {
        const ref = await wakeableComputerRef(deps.prisma, freshComputer);
        const bootCtx = { ...ctx, screenLeaseId: screenLeaseIdForRun(lease, manualRunId) };
        await hydrateComputerBrowserSync(deps, ref, bootCtx, bot.id);
      }
      scheduleComputerSleep(deps.jobs, bot.computer.id);
    } catch (error) {
      // The bot was deleted or moved to another computer while this boot waited.
      if (isRecordNotFound(error)) {
        throw new ClientError("NOT_FOUND", "Computer no longer exists");
      }
      throw error;
    } finally {
      if (owned) await releaseComputerExecutionLease(deps.prisma, lease);
      await deps.events.publishSpaceChange?.(actor.spaceId, "computerUpdates");
    }
    return computerStatus(deps, actor, bot.id);
  }
  return {
    computer: {
      status: authed.computer.status.handler(async ({ context, input }) =>
        computerStatus(deps, context.actor, input.botId),
      ),
      boot: authed.computer.boot.handler(async ({ context, input, signal }) => {
        const bot = await computerBot(context.actor, input.botId);
        if (!bot.computer) throw new IsolationError();
        const ctx = computerContext(context.actor, bot.id, "boot");
        if (bot.computer.state === "running" && bot.computer.providerRef) {
          const ref = await wakeableComputerRef(deps.prisma, bot.computer);
          try {
            const mode = parseComputerMode(bot.computer.scope);
            // Dedicated computers skip the team directory check, so nothing contacts the guest.
            if (mode === "dedicated" && (await checkPause(ref, ctx)))
              throw new SandboxPausedError("The provider paused this computer");
            await ensureComputerWorkspaceLayout(deps.sandbox, ref, mode, bot.id, ctx);
            await hydrateComputerBrowserSync(deps, ref, ctx, bot.id);
            scheduleComputerSleep(deps.jobs, bot.computer.id);
            return computerStatus(deps, context.actor, input.botId);
          } catch (error) {
            if ((await recordFailure(context.actor, bot.id, bot.computer, error)) === "stale")
              return computerStatus(deps, context.actor, input.botId);
          }
        }
        return bootNow(context.actor, bot, "boot", signal);
      }),
      keepAwake: authed.computer.keepAwake.handler(({ context, input }) =>
        setComputerWake(deps, context.actor, input),
      ),
      stop: authed.computer.stop.handler(async ({ context, input }) => {
        const bot = await getComputerBot(deps, context.actor, input.botId);
        if (!bot.computer) throw new IsolationError();
        assertNotAnotherPersonsControl(bot.computer, context.actor);
        // A repeated Stop must not turn an unsafe guest back into an auto-startable one.
        if (bot.computer.state === "quarantined") {
          if (bot.computer.providerRef)
            await deps.sandbox.stop(
              toComputerRef(bot.computer),
              computerContext(context.actor, bot.id, "stop"),
            );
          return computerStatus(deps, context.actor, input.botId);
        }
        const controlLeaseId = bot.computer.controlLeaseId;
        const now = new Date();
        const claimed = await deps.prisma.computer.updateMany({
          where: {
            id: bot.computer.id,
            // Provision may resume the sandbox after Stop returns; let the boot finish first. Stop
            // acts on the state it read, so one that changed since is busy too.
            state: { equals: bot.computer.state, notIn: ["booting", "suspending", "quarantined"] },
            providerRef: bot.computer.providerRef,
            kind: bot.computer.kind,
            maintenanceId: null,
            executionLeases: {
              none: { botId: { not: bot.id }, expiresAt: { gt: now } },
            },
          },
          data: { state: "suspending" },
        });
        if (claimed.count !== 1) throw new ORPCError("CONFLICT", { message: "Computer is busy" });
        const otherRun = await otherActiveRunOnComputer(deps.prisma, bot.computer.id, bot.id);
        if (otherRun) {
          await deps.prisma.computer.updateMany({
            where: { id: bot.computer.id, state: "suspending" },
            data: { state: bot.computer.state },
          });
          throw new ORPCError("CONFLICT", {
            message: "Other Team bots are still using this computer",
          });
        }
        await expireComputerExecutionLeases(deps.prisma, {
          computerId: bot.computer.id,
          botId: bot.id,
        });
        let stopping = false;
        try {
          let paused = bot.computer.state === "stopped" || bot.computer.state === "suspended";
          let gone = false;
          if (bot.computer.providerRef) {
            const ctx = computerContext(context.actor, bot.id, "stop");
            const ref = toComputerRef(bot.computer);
            try {
              if (paused) {
                // It was saved when it went down or its provider kept the disk, so a save would only
                // wake it.
                stopping = true;
                await deps.sandbox.stop(ref, ctx, { keepUnsaved: true });
              } else {
                paused =
                  (await checkpointAndStopComputer(deps, bot.computer, ref, ctx, () => {
                    stopping = true;
                  })) === "gone";
              }
            } catch (error) {
              // The sandbox is already gone: nothing left to checkpoint or stop.
              if (!isSandboxGoneError(error)) throw error;
              gone = true;
            }
          }
          const stopped = await deps.prisma.computer.updateMany({
            where: {
              id: bot.computer.id,
              state: "suspending",
              providerRef: bot.computer.providerRef,
              kind: bot.computer.kind,
            },
            data:
              paused && !gone && bot.computer.providerRef
                ? {
                    ...stoppedComputer({ machine: "kept", control: "keep" }),
                    ...controlAfterPause(controlLeaseId),
                  }
                : stoppedComputer({
                    machine: gone ? await lostMachine(deps.prisma, bot.computer) : "kept",
                    control: "release",
                  }),
          });
          if (stopped.count !== 1) return computerStatus(deps, context.actor, input.botId);
          await recordComputerRunEnd(
            deps.prisma,
            bot.computer,
            gone || paused ? "gone" : "stopped",
          );
          await endTeachingWithLease(deps, context.actor.spaceId, controlLeaseId);
        } catch (error) {
          // A failed save, or a stop the provider put off, leaves the computer up: hand it back
          // to idle sleep and metering instead of hiding it as an error.
          const stillUp = !stopping || sleepDeferReason(error) !== undefined;
          await deps.prisma.computer
            .updateMany({
              where: { id: bot.computer.id, state: "suspending" },
              data: { state: stillUp ? bot.computer.state : "error" },
            })
            .catch(() => undefined);
          if (stillUp)
            scheduleComputerSleep(deps.jobs, bot.computer.id, undefined, rateLimitEnds(error));
          throw error;
        }
        await deps.jobs.cancel(
          computerControlExpireJobKey(bot.computer.id, controlLeaseId ?? undefined),
        );
        return computerStatus(deps, context.actor, input.botId);
      }),
      restart: authed.computer.restart.handler(async ({ context, input }) => {
        const bot = await getComputerBot(deps, context.actor, input.botId);
        return restartComputer(deps, context.actor, bot, input.expectedComputerId, () =>
          bootNow(context.actor, bot, "restart"),
        );
      }),
      recover: authed.computer.recover.handler(async ({ context, input }) => {
        const bot = await computerBot(context.actor, input.botId);
        if (!bot.computer) throw new IsolationError();
        assertComputerRepairTarget(bot.computer.id, input.expectedComputerId);
        assertNotAnotherPersonsControl(bot.computer, context.actor);
        if (!sandboxKindCapabilities(bot.computer.kind).inPlaceUpdate)
          throw new ORPCError("BAD_REQUEST", {
            message: "Computer recovery is not available on this device",
          });
        try {
          const update = await queueComputerUpdate(deps, bot.computer.id, bot.id, "recover");
          deps.analytics?.capture(context.actor.userId, {
            name: "computer_repair_started",
            action: "recover",
          });
          return update;
        } finally {
          // A refused start can still have dismissed earlier failures.
          await deps.events.publishSpaceChange?.(context.actor.spaceId, "computerUpdates");
        }
      }),
      reset: authed.computer.reset.handler(async ({ context, input }) => {
        const status = await runComputerReplace(deps, context, "reset", input);
        // Counted once the reset ran, so a refused request is not a repair.
        deps.analytics?.capture(context.actor.userId, {
          name: "computer_repair_started",
          action: "reset",
        });
        return status;
      }),
      erase: authed.computer.erase.handler(({ context, input }) =>
        runComputerReplace(deps, context, "erase", input),
      ),
      update: authed.computer.update.handler(async ({ context, input }) => {
        const bot = await computerBot(context.actor, input.botId);
        if (!bot.computer) throw new IsolationError();
        assertNotAnotherPersonsControl(bot.computer, context.actor);
        if (!sandboxKindCapabilities(bot.computer.kind).inPlaceUpdate)
          throw new ORPCError("BAD_REQUEST", {
            message: "Computer update is not available on this device",
          });
        try {
          return await queueComputerUpdate(deps, bot.computer.id, bot.id);
        } finally {
          await deps.events.publishSpaceChange?.(context.actor.spaceId, "computerUpdates");
        }
      }),
      updates: authed.computer.updates.handler(async ({ context }) => {
        const { computerWhere, botVisibility } = await updatesVisibleTo(deps.prisma, context.actor);
        const rows = await deps.prisma.computerUpdate.findMany({
          where: {
            status: { in: ["queued", "running", "interrupted", "failed"] },
            computer: { spaceId: context.actor.spaceId, ...computerWhere },
          },
          include: {
            computer: {
              include: {
                bots: {
                  where: { archivedAt: null, ...botVisibility },
                  select: { id: true, name: true },
                },
                memberBot: { select: { id: true, name: true } },
              },
            },
          },
          orderBy: { createdAt: "desc" },
        });
        return rows.map((row) => computerUpdateView(row));
      }),
      releaseInterrupted: authed.computer.releaseInterrupted.handler(() => {
        throw new ORPCError("FORBIDDEN");
      }),
      dismissUpdate: authed.computer.dismissUpdate.handler(async ({ context, input }) => {
        const { computerWhere } = await updatesVisibleTo(deps.prisma, context.actor);
        const dismissed = await deps.prisma.computerUpdate.updateMany({
          where: {
            id: input.id,
            status: "failed",
            computer: { spaceId: context.actor.spaceId, ...computerWhere },
          },
          data: { status: "dismissed" },
        });
        if (dismissed.count > 0)
          await deps.events.publishSpaceChange?.(context.actor.spaceId, "computerUpdates");
        return { ok: true as const };
      }),
      dismissDiskWarning: authed.computer.dismissDiskWarning.handler(async ({ context, input }) => {
        const computer = (await getComputerBot(deps, context.actor, input.botId)).computer;
        const percent = computer ? diskUsedPercent(computer) : null;
        if (computer && percent !== null) {
          await deps.prisma.computer.updateMany({
            where: { id: computer.id },
            data: { diskDismissedPercent: percent },
          });
        }
        return { ok: true as const };
      }),
      homeVersions: authed.computer.homeVersions.handler(async ({ context, input }) => {
        const computer = (await getComputerBot(deps, context.actor, input.botId)).computer;
        if (!computer) return [];
        const store = versionedHomeStore(deps.home, computer);
        if (!store) return [];
        const versions = await store.earlierVersions(computer.homeKey);
        return versions.map((version) => ({
          id: version.revision,
          savedAt: version.savedAt.toISOString(),
        }));
      }),
      restoreHomeVersion: authed.computer.restoreHomeVersion.handler(async ({ context, input }) => {
        const bot = await getComputerBot(deps, context.actor, input.botId);
        const { computer } = bot;
        if (!computer) throw new IsolationError();
        if (!(await mayChangeComputer(deps.prisma, context.actor, bot)))
          throw new ClientError("FORBIDDEN", "You can't restore this computer.");
        assertNotAnotherPersonsControl(computer, context.actor);
        const store = versionedHomeStore(deps.home, computer);
        if (!store)
          throw new ClientError("BAD_REQUEST", "Earlier versions are not kept for this computer");
        await store.restoreVersion(computer.homeKey, input.versionId);
        getLogger().info("computer.home_version_restored", { "computer.id": computer.id });
        return { ok: true as const };
      }),
      takeover: authed.computer.takeover.handler(async ({ context, input }) =>
        takeComputerControl(deps, context.actor, input.botId, input.existingLease),
      ),
      release: authed.computer.release.handler(async ({ context, input }) => {
        // Handing back also ends a teaching recording made under this control, saved as a draft.
        const handBack = async () => {
          const bot = await getComputerBot(deps, context.actor, input.botId);
          if (bot.computer) {
            await releaseComputerControl(
              deps,
              context.actor,
              bot.computer,
              bot.id,
              "released",
              input.leaseId,
            );
          }
        };
        if (input.reason === undefined && input.runId === undefined) {
          await handBack();
          return { ok: true as const };
        }
        // Done or Skip answers the bot's request and then hands back. A refused answer changes
        // nothing, including who controls the screen.
        const answered = await answerComputerRequest(
          deps,
          context.actor,
          input.botId,
          input.reason ?? "done",
          input.runId,
        );
        if (answered) return { ok: true as const };
        // The card waits for its answer to land, so one that changed nothing must say so.
        if (input.runId !== undefined) {
          throw new ORPCError("CONFLICT", { message: "The bot is no longer waiting" });
        }
        // The screen's I'm done with nothing waiting any more is a plain hand back.
        await handBack();
        return { ok: true as const };
      }),
      input: authed.computer.input.handler(async ({ context, input }) => {
        const bot = await computerBot(context.actor, input.botId);
        const computer = bot.computer;
        if (!computer || !holdsComputerControl(computer, bot.id, context.actor)) {
          await expireStaleComputerControl(deps, computer);
          throw new ORPCError("FORBIDDEN");
        }
        if (await endControlWithoutRight(deps, context.actor, bot))
          throw new ComputerControlForbiddenError();
        if (!computer.providerRef) return { ok: true as const };
        const sensitive = input.payload.sensitive === true;
        const skillId =
          typeof input.payload.skillId === "string" && input.payload.skillId
            ? input.payload.skillId
            : undefined;
        const mapped = {
          ...(input.kind === "key"
            ? { kind: "key" as const, key: String(input.payload.key ?? ""), sensitive }
            : input.kind === "clipboard"
              ? {
                  kind: "clipboard" as const,
                  text: String(input.payload.text ?? ""),
                  sensitive,
                }
              : input.kind === "scroll"
                ? {
                    kind: "scroll" as const,
                    direction: scrollDirection(input.payload.direction),
                    amount: Number(input.payload.amount ?? 3),
                    ...scrollPoint(input.payload),
                    sensitive,
                  }
                : {
                    kind: "pointer" as const,
                    x: Number(input.payload.x ?? 0),
                    y: Number(input.payload.y ?? 0),
                    button: (input.payload.button as "left" | "right" | undefined) ?? "left",
                    type:
                      (input.payload.type as "move" | "down" | "up" | "click" | undefined) ??
                      "click",
                    sensitive,
                  }),
          ...(skillId ? { skillId } : {}),
        };
        const outcome = await taughtSkills.recordInput(context.actor, bot.id, mapped);
        if (outcome === "stale") return { ok: true as const };
        if (outcome !== "recorded") {
          await applyTeachingDesktopInput(
            deps,
            computer,
            mapped,
            computerContext(context.actor, bot.id, "input"),
          );
        }
        await deps.prisma.computer.updateMany({
          where: { id: computer.id, state: "running" },
          data: { updatedAt: new Date(), lastForegroundAt: new Date() },
        });
        scheduleComputerSleep(deps.jobs, computer.id);
        return { ok: true as const };
      }),
      files: authed.computer.files.handler(async ({ context, input }) => {
        const bot = await getComputerBot(deps, context.actor, input.botId);
        // A member's own computer that nothing has used yet has no files.
        if (!bot.computer) return [];
        const computer = bot.computer;
        const computerMode = parseComputerMode(computer.scope);
        const ctx = computerContext(context.actor, bot.id, "files");
        const storedPath = callerWorkspacePath(() =>
          resolveBotWorkspacePath(computerMode, bot.id, input.path),
        );
        let entries: Awaited<ReturnType<SandboxProvider["listFiles"]>>;
        if (computer.state === "running" && computer.providerRef) {
          await deps.prisma.computer.updateMany({
            where: { id: computer.id, state: "running" },
            data: { updatedAt: new Date() },
          });
          scheduleComputerSleep(deps.jobs, computer.id);
          const ref = await wakeableComputerRef(deps.prisma, computer);
          await ensureComputerWorkspaceLayout(deps.sandbox, ref, computerMode, bot.id, ctx);
          entries = await deps.sandbox.listFiles(ref, storedPath, ctx);
        } else {
          entries = await deps.home.list(computer.homeKey, storedPath, ctx);
        }
        return entries.map((entry) => ({
          ...entry,
          path: displayBotWorkspacePath(computerMode, bot.id, input.path, entry.path),
        }));
      }),
      readFile: authed.computer.readFile.handler(async ({ context, input }) => {
        const bot = await getComputerBot(deps, context.actor, input.botId);
        if (!bot.computer) throw new IsolationError();
        const computerMode = parseComputerMode(bot.computer.scope);
        const ctx = computerContext(context.actor, bot.id, "read");
        const storedPath = callerWorkspacePath(() =>
          resolveBotWorkspacePath(computerMode, bot.id, input.path),
        );
        let content: string;
        if (bot.computer.state === "running" && bot.computer.providerRef) {
          await deps.prisma.computer.updateMany({
            where: { id: bot.computer.id, state: "running" },
            data: { updatedAt: new Date() },
          });
          scheduleComputerSleep(deps.jobs, bot.computer.id);
          const bytes = await deps.sandbox
            .readFile(await wakeableComputerRef(deps.prisma, bot.computer), storedPath, ctx, {
              maxBytes: MAX_COMPUTER_TEXT_FILE_BYTES,
            })
            .catch((error: unknown) => {
              if (error instanceof SandboxFileTooLargeError) {
                throw new ClientError("BAD_REQUEST", "file is too large to preview");
              }
              throw error;
            });
          try {
            content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
          } catch (error) {
            if (!(error instanceof TypeError)) throw error;
            throw new ClientError("BAD_REQUEST", "file is not a text file");
          }
        } else {
          try {
            content = await deps.home.readFile(bot.computer.homeKey, storedPath, ctx, {
              maxBytes: MAX_COMPUTER_TEXT_FILE_BYTES,
            });
          } catch (error) {
            if (error instanceof SandboxFileTooLargeError) {
              throw new ClientError("BAD_REQUEST", "file is too large to preview");
            }
            // The file browser can ask for a file deleted since it last listed, or a folder path.
            if (error instanceof Error && "code" in error) {
              if (error.code === "ENOENT") throw new ClientError("NOT_FOUND", "file not found");
              if (error.code === "EISDIR") {
                throw new ClientError("BAD_REQUEST", "path is a directory");
              }
            }
            throw error;
          }
        }
        return { path: input.path, content };
      }),
      downloadFile: authed.computer.downloadFile.handler(async ({ context, input }) => {
        const bot = await getComputerBot(deps, context.actor, input.botId);
        const computer = bot.computer;
        if (!computer) throw new IsolationError();
        // The stopped-computer home store is text-only; binary transfer needs the live machine.
        if (computer.state !== "running" || !computer.providerRef) {
          throw new ORPCError("CONFLICT", { message: "Start the computer first." });
        }
        await keepComputerAwake(deps, computer.id);
        const storedPath = callerWorkspacePath(() =>
          resolveBotWorkspacePath(parseComputerMode(computer.scope), bot.id, input.path),
        );
        const bytes = await deps.sandbox
          .readFile(
            await wakeableComputerRef(deps.prisma, computer),
            storedPath,
            computerContext(context.actor, bot.id, "download"),
            { maxBytes: transferMaxBytes(deps, computer.kind) },
          )
          .catch((error: unknown) => {
            if (error instanceof SandboxFileTooLargeError) {
              throw new ClientError(
                "BAD_REQUEST",
                `File exceeds the ${attachmentSizeLabel(error.maxBytes)} download limit.`,
              );
            }
            throw error;
          });
        return { path: input.path, contentBase64: Buffer.from(bytes).toString("base64") };
      }),
      uploadFile: authed.computer.uploadFile.handler(async ({ context, input }) => {
        let bot = await computerBot(context.actor, input.botId);
        if (await expireStaleComputerControl(deps, bot.computer)) {
          bot = await computerBot(context.actor, input.botId);
        }
        const computer = bot.computer;
        if (!computer) throw new IsolationError();
        if (computer.state !== "running" || !computer.providerRef) {
          throw new ORPCError("CONFLICT", { message: "Start the computer first." });
        }
        if (!holdsComputerControl(computer, bot.id, context.actor)) {
          throw new ORPCError("FORBIDDEN", { message: "Take control first." });
        }
        if (await endControlWithoutRight(deps, context.actor, bot))
          throw new ComputerControlForbiddenError();
        const maxBytes = transferMaxBytes(deps, computer.kind);
        if (input.contentBase64.length > Math.ceil(maxBytes / 3) * 4) {
          throw new ORPCError("BAD_REQUEST", {
            message: `File exceeds the ${attachmentSizeLabel(maxBytes)} upload limit.`,
          });
        }
        const content = Buffer.from(input.contentBase64, "base64");
        if (content.byteLength > maxBytes) {
          throw new ORPCError("BAD_REQUEST", {
            message: `File exceeds the ${attachmentSizeLabel(maxBytes)} upload limit.`,
          });
        }
        await keepComputerAwake(deps, computer.id);
        const storedPath = callerWorkspacePath(() =>
          resolveBotUploadPath(parseComputerMode(computer.scope), bot.id, input.path),
        );
        await deps.sandbox.writeFile(
          await wakeableComputerRef(deps.prisma, computer),
          { path: storedPath, content },
          computerContext(context.actor, bot.id, "upload"),
        );
        return { ok: true as const };
      }),
      commands: authed.computer.commands.handler(async ({ context, input }) => {
        const bot = await getComputerBot(deps, context.actor, input.botId);
        const events = await deps.prisma.event.findMany({
          where: {
            spaceId: context.actor.spaceId,
            botId: bot.id,
            type: "computer.command",
            // A private bot's commands here are the ones run on this member's own computer.
            ...botEventsVisibleWhere(bot, context.actor.userId),
          },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: COMPUTER_COMMAND_HISTORY_EVENTS,
          select: { payload: true, createdAt: true },
        });
        return foldComputerCommands(
          events.reverse().flatMap((event) => {
            const parsed = ComputerCommandSchema.safeParse(event.payload);
            return parsed.success
              ? [{ ...parsed.data, createdAt: event.createdAt.toISOString() }]
              : [];
          }),
        );
      }),
      terminalUrl: authed.computer.terminalUrl.handler(async ({ context, input }) => {
        let bot = await computerBot(context.actor, input.botId);
        if (await expireStaleComputerControl(deps, bot.computer)) {
          bot = await computerBot(context.actor, input.botId);
        }
        const computer = bot.computer;
        if (
          !computer?.providerRef ||
          computer.state !== "running" ||
          !deps.sandbox.connectTerminal ||
          !sandboxKindCapabilities(computer.kind).terminal
        ) {
          return { url: null };
        }
        // Same rule as the interactive screen: only the user holding this bot's control lease.
        if (!holdsComputerControl(computer, bot.id, context.actor) || !computer.controlLeaseId) {
          throw new ORPCError("FORBIDDEN", { message: "Take control first." });
        }
        if (await endControlWithoutRight(deps, context.actor, bot))
          throw new ComputerControlForbiddenError();
        const ref = await wakeableComputerRef(deps.prisma, computer);
        const termCtx = await computerScreenContext(
          deps.prisma,
          context.actor,
          computer.id,
          bot.id,
          "terminal",
        );
        await hydrateComputerBrowserSync(deps, ref, termCtx, bot.id);
        const session = await deps.sandbox
          .connectTerminal(
            ref,
            {
              controlToken: computer.controlLeaseId,
              cwd: resolveBotWorkspaceCwd(parseComputerMode(computer.scope), bot.id, undefined),
            },
            termCtx,
          )
          .catch(async (error: unknown) => {
            await recordFailure(context.actor, bot.id, computer, error);
            return null;
          });
        if (!session) return { url: null };
        await keepComputerAwake(deps, computer.id);
        return {
          url: addScreenProxyCapability(
            withViewOnly(session.url, false),
            deps.env.screenProxySecret,
            deps.env.webOrigin,
            {
              botId: bot.id,
              computerId: computer.id,
              botGeneration: bot.screenGeneration,
              computerGeneration: computer.screenGeneration,
              controlLeaseId: computer.controlLeaseId,
            },
            undefined,
            session.headers,
            session.tunnel,
          ),
        };
      }),
      screenUrl: authed.computer.screenUrl.handler(async ({ context, input }) => {
        let bot = await computerBot(context.actor, input.botId);
        if (await expireStaleComputerControl(deps, bot.computer)) {
          bot = await computerBot(context.actor, input.botId);
        }
        if (
          !bot.computer?.providerRef ||
          (bot.computer.state !== "running" && bot.computer.state !== "booting")
        ) {
          return { url: null };
        }
        const computer = bot.computer;
        // Everyone in the Space can watch; only the person holding control can drive it.
        const holder =
          holdsExpectedComputerControl(computer, bot.id, context.actor, input.controlLeaseId) &&
          !(await endControlWithoutRight(deps, context.actor, bot));
        const interactive = holder && !input.viewOnly;
        const screenRef = await wakeableComputerRef(deps.prisma, computer);
        const screenCtx = computerContext(context.actor, bot.id, "screen");
        await hydrateComputerBrowserSync(deps, screenRef, screenCtx, bot.id);
        const session = await deps.sandbox
          .connectScreen(
            screenRef,
            {
              view: "stream",
              interactive,
              controlToken: interactive ? (computer.controlLeaseId ?? undefined) : undefined,
            },
            await computerScreenContext(deps.prisma, context.actor, computer.id, bot.id, "screen"),
          )
          .catch(async (error: unknown) => {
            if (error instanceof ComputerScreenUnavailableError) {
              throw new ClientError("CONFLICT", error.message);
            }
            await recordFailure(context.actor, bot.id, computer, error);
            return null;
          });
        if (!session?.url) return { url: null };
        if (!input.preview) scheduleComputerSleep(deps.jobs, bot.computer.id);
        const viewUrl = withViewOnly(session.url, !interactive);
        const url = addScreenProxyCapability(
          viewUrl,
          deps.env.screenProxySecret,
          deps.env.webOrigin,
          {
            botId: bot.id,
            computerId: computer.id,
            botGeneration: bot.screenGeneration,
            computerGeneration: computer.screenGeneration,
            controlLeaseId: computer.controlLeaseId,
          },
          undefined,
          session.headers,
          session.tunnel,
        );
        let externalUrl: string | undefined;
        // The web viewer serves its own SDK and only allows same-origin framing. The fragment
        // carries the one-use login without sending it in the request for the viewer itself.
        if (input.viewOnly && session.singleUseSignIn && url === viewUrl && URL.canParse(viewUrl)) {
          const issued = new URL(viewUrl);
          if (issued.protocol !== "http:" && issued.protocol !== "https:") {
            const viewer = new URL(COMPUTER_SCREEN_PATH, deps.env.webOrigin);
            viewer.hash = issued.searchParams.toString();
            externalUrl = viewer.toString();
          }
        }
        return {
          url,
          externalUrl,
          // The view is part of what a screen shows: taking or releasing control changes it.
          ...(session.singleUseSignIn
            ? {
                singleUseSignIn: {
                  screen: `${session.singleUseSignIn.screen}:${interactive ? "control" : "view"}`,
                },
              }
            : {}),
        };
      }),
      preview: authed.computer.preview.handler(async ({ context, input }) => {
        const bot = await getComputerBot(deps, context.actor, input.botId);
        const computer = bot.computer;
        if (!computer?.providerRef || computer.state !== "running") return { image: null };
        // A card shows the screen only while its run waits, before and after the capture.
        const stillWaiting = async () =>
          !input.runId ||
          Boolean(
            await waitingTakeoverRun(deps, context.actor.spaceId, bot.id, computer, input.runId),
          );
        if (!(await stillWaiting())) return { image: null };
        const observation = await deps.sandbox
          .observe(
            await wakeableComputerRef(deps.prisma, computer),
            await computerScreenContext(deps.prisma, context.actor, computer.id, bot.id, "screen"),
          )
          .catch(async (error: unknown) => {
            if (isSandboxGoneError(error) || isSandboxPausedError(error))
              await recordFailure(context.actor, bot.id, computer, error);
            else getLogger().warn("computer.preview_failed", { error });
            return null;
          });
        if (!observation || !(await stillWaiting())) return { image: null };
        const data = Buffer.from(observation.image).toString("base64");
        return { image: `data:${observation.mimeType};base64,${data}` };
      }),
      heartbeat: authed.computer.heartbeat.handler(async ({ context, input }) => {
        const bot = await getComputerBot(deps, context.actor, input.botId);
        const computer = bot.computer;
        const holder = holdsExpectedComputerControl(
          computer,
          bot.id,
          context.actor,
          input.controlLeaseId,
        );
        if (holder && computer?.controlLeaseId) {
          if (await endControlWithoutRight(deps, context.actor, bot))
            throw new ComputerControlEndedError();
          const renewed = await renewComputerControl(
            deps,
            computer.id,
            computer.controlLeaseId,
            controlLeaseExpiresAt(),
          );
          if (!renewed && input.controlLeaseId) throw new ComputerControlEndedError();
        }
        if (bot.computer?.state === "running" && bot.computer.providerRef) {
          await deps.prisma.computer.updateMany({
            where: {
              id: bot.computer.id,
              state: "running",
              controlLeaseId: bot.computer.controlLeaseId,
            },
            data: {
              updatedAt: new Date(),
              ...(holder && input.controlLeaseId && input.userInput
                ? { lastForegroundAt: new Date() }
                : {}),
            },
          });
          await touchRunningComputer(deps, bot.computer).catch(() => undefined);
        }
        return { ok: true as const };
      }),
    },
  };
}
