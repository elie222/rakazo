import type { ProductAnalytics } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";

/**
 * The outcome of choosing credits with none on the account: the purchase that funds it.
 * Only an owner whose latest try at connecting a first model was that choice is counted,
 * once. It lands from the payment provider, so no app is named.
 */
export async function reportCreditsConnected(
  prisma: PrismaClient,
  analytics: ProductAnalytics | undefined,
  organizationId: string,
) {
  if (!analytics) return;
  const waiting = await prisma.user.findFirst({
    where: {
      pendingCreditsConnect: { not: null },
      members: { some: { organizationId, role: { contains: "owner" } } },
    },
    select: { id: true, pendingCreditsConnect: true },
  });
  const attempt = waiting?.pendingCreditsConnect;
  if (!waiting || !attempt) return;
  const taken = await prisma.user.updateMany({
    where: { id: waiting.id, pendingCreditsConnect: attempt },
    data: { pendingCreditsConnect: null },
  });
  if (taken.count === 1)
    analytics.capture(waiting.id, { name: "model_connected", method: "credits", attempt });
}
