import type { ProductAnalytics } from "@rakazo/adapter-kit";
import type { StarterCreditRecoveryInput } from "@rakazo/contracts";
import { StarterCreditFailure } from "@rakazo/contracts";
import { z } from "zod";
import type { PrismaClient } from "../database/client.js";
import { Prisma } from "../database/client.js";
import { readJsonColumn } from "../database/json-column.js";
import { modelCreditGrantId } from "./model-credit-grant.js";

const Recovery = z.object({
  failure: StarterCreditFailure,
  step: z.enum(["failed", "shown", "clicked"]),
  failedAt: z.number(),
  clickedAt: z.number().optional(),
});
const windowMs = 30 * 60_000;

export async function rememberStarterCreditFailure(
  prisma: PrismaClient,
  userId: string,
  failure: z.infer<typeof StarterCreditFailure>,
) {
  await prisma.user.updateMany({
    where: { id: userId, modelConnectStarts: failure.attempt },
    data: { starterCreditRecovery: { failure, step: "failed", failedAt: Date.now() } },
  });
}

type Reply = { step: "succeeded"; runId: string; createdAt: Date };

/** Only the server supplies the failure details and verifies the reply and its funding. */
export async function trackStarterCreditRecovery(
  prisma: PrismaClient,
  analytics: ProductAnalytics,
  userId: string,
  input: StarterCreditRecoveryInput | Reply,
): Promise<number | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { starterCreditRecovery: true, modelConnectStarts: true },
  });
  if (!user?.starterCreditRecovery) return null;
  const previous = readJsonColumn(
    Recovery,
    user.starterCreditRecovery,
    { table: "user", column: "starterCreditRecovery", id: userId },
    "reject",
  );
  const { failure, step, failedAt, clickedAt } = previous;
  const now = Date.now();
  if (failure.attempt !== user.modelConnectStarts || now - failedAt > windowMs) return null;
  if (input.step === "shown") {
    if (failure.surface !== input.surface || step === "clicked") return null;
    if (step === "shown") return failure.attempt;
  } else if (input.step === "clicked") {
    if (step !== "shown" || input.attempt !== failure.attempt) return null;
  } else {
    if (step !== "clicked" || !clickedAt || input.createdAt.getTime() < clickedAt) return null;
    const run = await prisma.run.findUnique({
      where: { id: input.runId },
      select: { space: { select: { organizationId: true } } },
    });
    const organizationId = run?.space.organizationId;
    if (!organizationId) return null;
    const [reply, charge] = await Promise.all([
      prisma.message.findFirst({
        where: { runId: input.runId, role: "bot" },
        select: { id: true },
      }),
      prisma.modelCreditEntry.findFirst({
        where: {
          organizationId,
          userId,
          runId: input.runId,
          amountMicros: { lt: 0n },
          pending: false,
          allocations: { array_contains: [{ lotId: modelCreditGrantId(organizationId) }] },
        },
        select: { id: true },
      }),
    ]);
    if (!reply || !charge) return null;
  }
  // A concurrent screen, newer attempt or second completed run must not emit the same step.
  const changed = await prisma.user.updateMany({
    where: {
      id: userId,
      modelConnectStarts: failure.attempt,
      starterCreditRecovery: { equals: previous },
    },
    data: {
      starterCreditRecovery:
        input.step === "succeeded"
          ? Prisma.DbNull
          : {
              failure,
              step: input.step,
              failedAt,
              ...(input.step === "clicked" ? { clickedAt: now } : {}),
            },
    },
  });
  if (changed.count)
    analytics.capture(userId, { name: `starter_credits_recovery_${input.step}`, ...failure });
  return failure.attempt;
}
