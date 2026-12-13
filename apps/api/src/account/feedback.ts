import type { Actor } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";

const FEEDBACK_REPORTS_PER_HOUR = 5;
const HOUR_MS = 60 * 60 * 1000;

export async function submitFeedback(
  prisma: PrismaClient,
  actor: Pick<Actor, "userId" | "spaceId">,
  input: { kind: "bug" | "feedback"; description: string },
  now = Date.now(),
): Promise<{ id: string }> {
  const recent = await prisma.feedbackReport.count({
    where: { userId: actor.userId, createdAt: { gte: new Date(now - HOUR_MS) } },
  });
  if (recent >= FEEDBACK_REPORTS_PER_HOUR) {
    throw new ClientError(
      "TOO_MANY_REQUESTS",
      "Too many reports in the last hour. Try again later.",
    );
  }
  const report = await prisma.feedbackReport.create({
    data: {
      userId: actor.userId,
      spaceId: actor.spaceId,
      kind: input.kind,
      description: input.description,
    },
    select: { id: true },
  });
  return { id: report.id };
}
