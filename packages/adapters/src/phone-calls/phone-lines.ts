import { runAsSystem } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { PhoneCallServiceDeps, PlaceCallRun } from "./phone-call-service.js";

/** The user's line, bought on their first call. */
export async function userPhoneLine(
  deps: Pick<PhoneCallServiceDeps, "prisma" | "telephony" | "providerId" | "limits">,
  run: Pick<PlaceCallRun, "spaceId" | "userId">,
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
  const bought = await deps.telephony
    .buyNumber({ voiceUrl }, AbortSignal.timeout(30_000))
    .catch((error: unknown) => {
      getLogger().warn("phone_call.buy_number_failed", { error });
      return undefined;
    });
  if (!bought) return { error: "A phone number could not be set up. Try again later." };
  try {
    return await runAsSystem("record a user's phone line", () =>
      deps.prisma.phoneLine.create({
        data: {
          spaceId: run.spaceId,
          userId: run.userId,
          provider: deps.providerId,
          externalId: bought.externalId,
          number: bought.number,
        },
        select: { id: true, number: true },
      }),
    );
  } catch (error) {
    // Another call bought one first: keep theirs and give this number back.
    const raced = await runAsSystem("find a user's phone line", () =>
      deps.prisma.phoneLine.findUnique({ where, select: { id: true, number: true } }),
    );
    await deps.telephony
      .releaseNumber(bought.externalId, AbortSignal.timeout(30_000))
      .catch((releaseError: unknown) =>
        getLogger().error("phone_call.release_failed", { error: releaseError }),
      );
    if (raced) return raced;
    throw error;
  }
}
