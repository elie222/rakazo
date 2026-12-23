import type { AdapterContext, ComputerRef } from "@rakazo/adapter-kit";
import type { ComputerMode } from "@rakazo/contracts";
import { ClientError, deadlineSignal, withAbort } from "@rakazo/core";
import { runAsSystem, runAsSystemInTransaction } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import {
  BROWSER_EGRESS_RUN_TRIGGERS,
  browserEgressApproval,
  browserEgressBotScope,
  browserEgressDeviceScope,
  lockBrowserEgressPairing,
  matchesBrowserEgressApproval,
} from "../../computers/browser-egress-access.js";
import type { RunHold } from "../lifecycle/run-attempt.js";
import type { RunRecords } from "./run-assembly-records.js";
import { computerNeedsRecovery } from "./run-computer.js";

const BROWSER_EGRESS_CLEANUP_TIMEOUT_MS = 60_000;

export class BrowserEgressUnavailableError extends ClientError {
  constructor(cause?: unknown) {
    super(
      "SERVICE_UNAVAILABLE",
      cause === undefined
        ? "The paired computer is unavailable for this run’s browser route. Reconnect it or select Use cloud only in Browser routing."
        : "The bot’s computer could not set up browser routing. Try again or select Use cloud only in Browser routing.",
      undefined,
      { cause },
    );
  }
}

export function runBrowserRouting(
  hold: RunHold,
  { bot, nonOwnerChatRun }: RunRecords,
  context: AdapterContext,
  computerMode: ComputerMode,
) {
  const { deps, run, runId, fence, workerId } = hold;
  const setting = browserEgressApproval(bot.browserEgress);
  const usedDesktop = run.browserEgressRoute === "desktop";
  const usedDefaultRoute =
    run.browserEgressRoute === "default" || run.browserEgressRoute === "cloud";
  const interruptedSetup = run.browserEgressRoute === "installing";
  const botScope = browserEgressBotScope(run.userId);
  const eligible =
    deps.browserEgress !== undefined &&
    run.userId === bot.userId &&
    !nonOwnerChatRun &&
    computerMode === "dedicated" &&
    BROWSER_EGRESS_RUN_TRIGGERS.includes(run.trigger);
  const requested =
    setting &&
    eligible &&
    !usedDefaultRoute &&
    (!usedDesktop || setting.deviceId === run.browserEgressDeviceId);
  // Read desktop availability when the run starts, even if the bot opens Chrome later.
  const planned =
    requested &&
    deps.browserEgress &&
    bestEffort(
      "select the route for the bot browser",
      deps.browserEgress({ run, fence, setting, signal: context.signal }),
    );

  return async (computer: ComputerRef) => {
    const lease = {
      id: runId,
      status: "running",
      leaseOwner: workerId,
      leaseFence: fence,
    } as const;
    if (!requested && !usedDesktop && !interruptedSetup) {
      if (eligible && !usedDefaultRoute) {
        context.signal.throwIfAborted();
        await deps.prisma.run.updateMany({ where: lease, data: { browserEgressRoute: "default" } });
      }
      return;
    }
    let route = await planned;
    context.signal.throwIfAborted();
    const approvalRow =
      route || usedDesktop
        ? await runAsSystem("check browser routing before setup", () =>
            deps.prisma.bot.findFirst({
              where: { id: run.botId, ...botScope },
              select: { browserEgress: true },
            }),
          )
        : null;
    const approval = approvalRow?.browserEgress;
    let current = browserEgressApproval(approval);
    if (current) {
      const { deviceId } = current;
      const paired = await runAsSystem("check the run's desktop pairing", () =>
        deps.prisma.userDevice.findFirst({
          where: browserEgressDeviceScope(deviceId, run.userId),
          select: { id: true },
        }),
      );
      if (!paired) current = null;
    }
    context.signal.throwIfAborted();
    let selectedApproval = setting;
    if (
      usedDesktop &&
      requested &&
      current &&
      current.deviceId === run.browserEgressDeviceId &&
      current.revision !== setting?.revision &&
      deps.browserEgress
    ) {
      selectedApproval = current;
      route = await bestEffort(
        "refresh the browser route after an approval edit",
        deps.browserEgress({ run, fence, setting: current, signal: context.signal }),
      );
      context.signal.throwIfAborted();
    }
    const approvedRoute =
      route &&
      selectedApproval &&
      matchesBrowserEgressApproval(current, selectedApproval, route.hosts)
        ? route
        : undefined;
    if (approvedRoute && deps.sandbox.configureBrowserEgress) {
      if (!usedDesktop && !interruptedSetup) {
        // A worker can exit after the sandbox installs the proxy but before it records the route.
        const setup = await deps.prisma.run.updateMany({
          where: lease,
          data: { browserEgressRoute: "installing" },
        });
        context.signal.throwIfAborted();
        if (!setup.count) throw new Error("Run lost its lease before browser route setup.");
      }
      try {
        context.browserEgressActive = await deps.sandbox.configureBrowserEgress(
          computer,
          approvedRoute,
          context,
        );
      } catch (error) {
        // The sandbox may have installed the proxy before we lost the reply.
        if (context.screenLeaseId && deps.sandbox.releaseScreen) {
          const signal = deadlineSignal(BROWSER_EGRESS_CLEANUP_TIMEOUT_MS);
          const cleanup = deps.sandbox.releaseScreen(computer, {
            ...context,
            signal,
            browserEgressActive: true,
          });
          await bestEffort("retire unconfirmed browser route", withAbort(cleanup, signal));
        }
        context.signal.throwIfAborted();
        if (computerNeedsRecovery(error)) throw error;
        throw new BrowserEgressUnavailableError(error);
      }
    }
    if (
      eligible &&
      usedDesktop &&
      current &&
      current.deviceId === run.browserEgressDeviceId &&
      !approvedRoute
    )
      throw new BrowserEgressUnavailableError();
    if (context.browserEgressActive && current) {
      const { deviceId, revision } = current;
      const saved = await deps.prisma.$transaction((tx) =>
        runAsSystemInTransaction(tx, "record the active browser route", async () => {
          if (!(await lockBrowserEgressPairing(tx, deviceId, run.userId))) return false;
          const result = await tx.run.updateMany({
            where: {
              ...lease,
              bot: { ...botScope, browserEgress: { path: ["revision"], equals: revision } },
            },
            data: { browserEgressRoute: "desktop", browserEgressDeviceId: deviceId },
          });
          return result.count > 0;
        }),
      );
      if (saved) {
        await deps.events.publishSpaceChange?.(run.spaceId, "runs");
        return;
      }
    }
    if (usedDesktop || interruptedSetup || context.browserEgressActive) {
      context.signal.throwIfAborted();
      try {
        if (!deps.sandbox.releaseScreen) throw new Error("Browser route cleanup is unavailable.");
        await deps.sandbox.releaseScreen(computer, {
          ...context,
          keepScreenWarm: true,
          browserEgressActive: true,
        });
      } catch (error) {
        context.signal.throwIfAborted();
        if (computerNeedsRecovery(error)) throw error;
        throw new BrowserEgressUnavailableError(error);
      }
      context.browserEgressActive = false;
    }
    const saved = await deps.prisma.run.updateMany({
      where: lease,
      data: { browserEgressRoute: "cloud", browserEgressDeviceId: null },
    });
    if (saved.count) await deps.events.publishSpaceChange?.(run.spaceId, "runs");
  };
}
