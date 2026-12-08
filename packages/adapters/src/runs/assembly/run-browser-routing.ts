import type { AdapterContext, ComputerRef } from "@rakazo/adapter-kit";
import type { ComputerMode } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import { browserEgressSetting } from "../../computers/browser-egress-access.js";
import { recordComputerDisk } from "../../computers/computer-disk.js";
import { scheduleComputerSleep } from "../../computers/computer-idle.js";
import type { RunHold } from "../lifecycle/run-attempt.js";
import type { RunRecords } from "./run-assembly-records.js";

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
  const setting = browserEgressSetting(bot.browserEgress);
  const usedDesktop = run.browserEgressRoute === "desktop";
  const usedCloud = run.browserEgressRoute === "cloud";
  const requested =
    setting &&
    run.userId === bot.userId &&
    !nonOwnerChatRun &&
    computerMode === "dedicated" &&
    !usedCloud &&
    (!usedDesktop || setting.deviceId === run.browserEgressDeviceId);
  // Read desktop availability when the run starts, even if the bot opens Chrome later.
  const planned =
    requested &&
    deps.browserEgress &&
    bestEffort(
      "select the route for the bot browser",
      deps.browserEgress({ run, fence, setting, signal: context.signal }),
    );

  return async (computer: ComputerRef, computerId: string) => {
    recordComputerDisk(deps, computerId, computer, context);
    scheduleComputerSleep(deps.jobs, computerId);
    if (!requested && !usedDesktop) return;
    const route = await planned;
    context.signal.throwIfAborted();
    const current =
      route || usedDesktop
        ? browserEgressSetting(
            (
              await deps.prisma.bot.findUnique({
                where: { id: run.botId, userId: run.userId },
                select: { browserEgress: true },
              })
            )?.browserEgress,
          )
        : null;
    context.signal.throwIfAborted();
    if (
      route &&
      current &&
      current.deviceId === setting?.deviceId &&
      route.hosts.every((host) => current.hosts.includes(host)) &&
      deps.sandbox.configureBrowserEgress
    ) {
      try {
        context.browserEgressActive = await deps.sandbox.configureBrowserEgress(
          computer,
          route,
          context,
        );
      } catch (error) {
        context.signal.throwIfAborted();
        throw new BrowserEgressUnavailableError(error);
      }
    }
    if (
      usedDesktop &&
      current?.deviceId === run.browserEgressDeviceId &&
      !context.browserEgressActive
    )
      throw new BrowserEgressUnavailableError();
    const saved = await deps.prisma.run.updateMany({
      where: { id: runId, status: "running", leaseOwner: workerId, leaseFence: fence },
      data: {
        browserEgressRoute: context.browserEgressActive ? "desktop" : "cloud",
        browserEgressDeviceId: context.browserEgressActive ? setting?.deviceId : null,
      },
    });
    if (saved.count) await deps.events.publishSpaceChange?.(run.spaceId, "runs");
  };
}
