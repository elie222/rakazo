import type { AdapterContext, ComputerRef } from "@rakazo/adapter-kit";
import type { ComputerMode } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging";
import { browserEgressSetting } from "../../computers/browser-egress-access.js";
import { recordComputerDisk } from "../../computers/computer-disk.js";
import { scheduleComputerSleep } from "../../computers/computer-idle.js";
import type { RunHold } from "../lifecycle/run-attempt.js";
import type { RunRecords } from "./run-assembly-records.js";

export function runBrowserRouting(
  hold: RunHold,
  { bot, nonOwnerChatRun }: RunRecords,
  context: AdapterContext,
  computerMode: ComputerMode,
) {
  const { deps, run, runId, fence, workerId } = hold;
  const setting = browserEgressSetting(bot.browserEgress);
  const requested =
    setting && run.userId === bot.userId && !nonOwnerChatRun && computerMode === "dedicated";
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
    if (!requested) return;
    const route = await planned;
    context.signal.throwIfAborted();
    if (route && route.expiresAt > Date.now() && deps.sandbox.configureBrowserEgress) {
      context.browserEgressActive =
        (await bestEffort(
          "configure the bot browser's desktop route",
          deps.sandbox.configureBrowserEgress(computer, route, context),
        )) === true;
    }
    const saved = await deps.prisma.run.updateMany({
      where: { id: runId, status: "running", leaseOwner: workerId, leaseFence: fence },
      data: { browserEgressRoute: context.browserEgressActive ? "desktop" : "cloud" },
    });
    if (saved.count) await deps.events.publishSpaceChange?.(run.spaceId, "runs");
  };
}
