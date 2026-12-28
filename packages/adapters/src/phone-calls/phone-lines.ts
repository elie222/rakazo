import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { runLeaseFor } from "../runs/assembly/run-messages.js";
import type { PhoneCallServiceDeps, PlaceCallRun } from "./phone-call-service.js";

type RunLease = ReturnType<typeof runLeaseFor>;

/** Requeued, claimed or running under another lease: the worker that runs it replays the call. */
export async function runTakenOver(
  prisma: Pick<PrismaClient, "run">,
  run: PlaceCallRun,
): Promise<boolean> {
  const current = await runAsSystem("check who runs the call", () =>
    prisma.run.findUnique({ where: { id: run.id }, select: { status: true } }),
  );
  return ["queued", "leased", "running"].includes(current?.status ?? "");
}

/** The run still holds the lease it placed the call under. */
export function activeRun(client: Pick<PrismaClient, "run">, run: PlaceCallRun, lease: RunLease) {
  return runAsSystem("verify the run still owns the call", () =>
    client.run.findFirst({
      where: {
        id: run.id,
        status: "running",
        ...(lease
          ? {
              leaseOwner: lease.owner,
              leaseFence: lease.fence,
              leaseExpiresAt: { gt: new Date() },
            }
          : {}),
      },
      select: { id: true },
    }),
  );
}

/** The user's line, bought on their first call. */
export async function userPhoneLine(
  deps: Pick<PhoneCallServiceDeps, "prisma" | "telephony" | "providerId" | "limits">,
  run: PlaceCallRun,
  lease: RunLease,
  signal: AbortSignal,
  voiceUrl: string,
): Promise<{ id: string; number: string } | { error: string }> {
  const where = { userId_provider: { userId: run.userId, provider: deps.providerId } };
  const existing = await runAsSystem("find a user's phone line", () =>
    deps.prisma.phoneLine.findUnique({ where, select: { id: true, number: true } }),
  );
  if (existing) return existing;
  const lines = await runAsSystem("count the deployment's phone lines", () =>
    deps.prisma.phoneLine.count({ where: { provider: deps.providerId } }),
  );
  if (lines >= deps.limits.maxNumbers) {
    return { error: "This deployment has no phone numbers left to give out." };
  }
  const active = await activeRun(deps.prisma, run, lease);
  if (!active) return { error: "The call is no longer active." };
  signal.throwIfAborted();
  const bought = await deps.telephony
    .buyNumber({ voiceUrl }, AbortSignal.timeout(30_000))
    .catch((error: unknown) => {
      getLogger().warn("phone_call.buy_number_failed", { error });
      return undefined;
    });
  if (!bought) return { error: "A phone number could not be set up. Try again later." };
  const release = () =>
    deps.telephony
      .releaseNumber(bought.externalId, AbortSignal.timeout(30_000))
      .catch((releaseError: unknown) =>
        getLogger().error("phone_call.release_failed", { error: releaseError }),
      );
  try {
    const line = await runAsSystem("record a user's phone line", () =>
      deps.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM runs WHERE id = ${run.id} FOR SHARE`;
        if (!(await activeRun(tx, run, lease)) || signal.aborted) return null;
        const saved = await tx.phoneLine.create({
          data: {
            spaceId: run.spaceId,
            userId: run.userId,
            provider: deps.providerId,
            externalId: bought.externalId,
            number: bought.number,
          },
          select: { id: true, number: true },
        });
        signal.throwIfAborted();
        return saved;
      }),
    );
    if (line) return line;
  } catch (error) {
    // Another call bought one first: keep theirs and give this number back.
    await release();
    const raced = await runAsSystem("find a user's phone line", () =>
      deps.prisma.phoneLine.findUnique({ where, select: { id: true, number: true } }),
    );
    if (raced) return raced;
    throw error;
  }
  await release();
  return { error: "The call is no longer active." };
}
