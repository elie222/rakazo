import { GraphileJobPublisher } from "@rakazo/adapters";
import { emailCopyAvailable } from "@rakazo/auth";
import { isUnifiedPlanSubscription } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { organizationOwnerId } from "@rakazo/db";
import type { ScheduleLifecycleEmail } from "../../email/lifecycle-email.js";
import { lifecycleEmailScheduler } from "../../email/lifecycle-email.js";
import type { AdminCommand, AdminResult } from "./admin-command.js";
import { AdminCommandError } from "./admin-command.js";

/**
 * Queues the day-one model credit, due now, for own-key plans that started in a window in which
 * the job was never queued, such as while the deployment lacked its copy. Plans after the window
 * already have their job, and requeueing would move it to now. The
 * job checks again when it runs and grants at most once per organization, so a rerun is harmless.
 */
export const modelCreditRequeueCommand: AdminCommand = {
  path: ["billing", "model-credit-requeue"],
  usage: "<started-after ISO time> [<started-before ISO time>] [--dry-run]",
  flags: ["dry-run"],
  parse: (args, flags) => {
    const [startedAfter, startedBefore, ...rest] = args;
    const since = startedAfter ? new Date(startedAfter) : undefined;
    const until = startedBefore ? new Date(startedBefore) : undefined;
    if (rest.length || !since || Number.isNaN(since.getTime())) return null;
    if (until && Number.isNaN(until.getTime())) return null;
    const dryRun = flags["dry-run"] === true;
    return ({ prisma, pool, env }) => {
      if (!emailCopyAvailable("model-credit"))
        throw new AdminCommandError("This deployment has no copy for the model-credit email");
      return requeueModelCredit(
        prisma,
        { since, until },
        dryRun
          ? "dry-run"
          : lifecycleEmailScheduler({
              kinds: ["model-credit"],
              prisma,
              jobs: new GraphileJobPublisher(pool, prisma),
              webOrigin: env.webOrigin,
              origin: env.authUrl,
              secret: env.authSecret,
            }),
      );
    };
  },
};

async function requeueModelCredit(
  prisma: PrismaClient,
  { since, until }: { since: Date; until?: Date },
  schedule: ScheduleLifecycleEmail | "dry-run",
): Promise<AdminResult> {
  const plans = (
    await prisma.billingAccount.findMany({
      where: {
        subscribedAt: { gte: since, lt: until },
        byokPriceCents: { not: null },
        creditAmountCents: null,
        organization: { modelConnections: { none: {} } },
      },
      select: {
        organizationId: true,
        creditAmountCents: true,
        byokTier: true,
        byokInterval: true,
        byokPriceCents: true,
      },
    })
  ).filter((plan) => !isUnifiedPlanSubscription(plan));
  let queued = 0;
  for (const { organizationId } of plans) {
    const userId = await organizationOwnerId(prisma, organizationId);
    if (!userId) continue;
    queued += 1;
    if (schedule !== "dry-run")
      await schedule("model-credit", { organizationId, userId }, new Date());
  }
  const dryRun = schedule === "dry-run";
  return {
    text: `${dryRun ? "Would queue" : "Queued"} the model credit for ${queued} of ${plans.length} own-key plans started since ${since.toISOString()}${until ? ` and before ${until.toISOString()}` : ""}.`,
    json: { dryRun, plans: plans.length, queued },
  };
}
