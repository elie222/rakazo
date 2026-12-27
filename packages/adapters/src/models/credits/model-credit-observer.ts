import type { ModelCallObserver, ProductAnalytics } from "@rakazo/adapter-kit";
import { HOSTED_MODEL_CREDITS_REQUIRED_ERROR } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  claimFirstGrantSpend,
  creditAccount,
  customerPriceUsd,
  memberBillingSummary,
  organizationForMember,
  recordCreditReceipt,
  reserveCredits,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";

import {
  atModelMultiple,
  modelCreditOfferings,
  offeringUsage,
} from "../../model-credits/offerings.js";
import { maximumModelCallCost } from "../../runtime/pi/usage/pi-usage.js";

export class HostedModelCreditsRequiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HostedModelCreditsRequiredError";
  }
}

/** The member belongs to no organization that could hold model credits. */
export class ModelCreditAccountUnavailableError extends Error {
  constructor() {
    super("Model credit account is unavailable");
    this.name = "ModelCreditAccountUnavailableError";
  }
}

/** Only deployment credentials are metered; a personal connection never reaches this boundary. */
export async function hostedModelCreditObserver(
  prisma: PrismaClient,
  scope: { userId: string; spaceId: string },
  analytics?: ProductAnalytics,
): Promise<ModelCallObserver> {
  const summary =
    typeof prisma.$queryRaw === "function" && typeof prisma.$connect === "function"
      ? await memberBillingSummary(prisma, scope)
      : undefined;
  const membership =
    summary !== undefined
      ? summary
        ? { organizationId: summary.organizationId, isOwner: summary.isOwner }
        : null
      : await organizationForMember(prisma, scope);
  if (!membership) throw new ModelCreditAccountUnavailableError();
  const account = summary?.hasCreditAccount
    ? {
        mode: summary.creditMode,
        balanceMicros: summary.balanceMicros,
        grantSpentAt: summary.grantSpentAt,
      }
    : await creditAccount(prisma, membership.organizationId);
  if (account.mode !== "credits" && account.balanceMicros <= 0n)
    throw new HostedModelCreditsRequiredError(HOSTED_MODEL_CREDITS_REQUIRED_ERROR);
  // Only an own-key plan's balance can be a grant; checked until its first spend is recorded.
  let grantUnspent = Boolean(analytics) && account.mode === "byok" && !account.grantSpentAt;
  const configuration = modelCreditOfferings();
  const snapshots = new Map<string, NonNullable<typeof configuration>["offerings"][number]>();
  return {
    beforeCall: async (call) => {
      const offering = configuration?.offerings.find(
        (entry) => entry.provider === call.provider && entry.modelId === call.modelId,
      );
      if (configuration && !offering)
        throw new HostedModelCreditsRequiredError("This model requires a personal connection");
      if (offering?.price && call.maxOutputTokens === null && offering.price.output > 0)
        throw new HostedModelCreditsRequiredError("This protocol requires a zero output tariff");
      const maximum = offering?.price
        ? maximumModelCallCost(
            offering.price,
            call.inputTokensEstimate,
            call.maxOutputTokens ?? 0,
            call.cacheWriteRetention,
          )
        : call.maxCostUsd === undefined
          ? undefined
          : customerPriceUsd("model", call.maxCostUsd);
      const reservation = await reserveCredits(
        prisma,
        "model",
        membership.organizationId,
        maximum ?? Number.NaN,
        {
          callId: call.callId,
          userId: scope.userId,
          spaceId: scope.spaceId,
          runId: call.runId,
          provider: call.provider,
          model: call.modelId,
          ...(offering?.price
            ? {
                usage: offeringUsage(offering, {
                  inputTokens: null,
                  outputTokens: null,
                  costUsd: null,
                  usageSource: "pending",
                })!,
              }
            : { priceMultiple: customerPriceUsd("model", 1) }),
        },
      );
      if (offering?.price) snapshots.set(reservation, offering);
      return reservation;
    },
    afterCall: async (reservationId, usage) => {
      const offering = snapshots.get(reservationId);
      const receipt = usage ?? {
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        usageSource: "not-started",
      };
      const priced = offering?.price ? offeringUsage(offering, receipt) : atModelMultiple(receipt);
      await recordCreditReceipt(prisma, reservationId, priced);
      if (offering) snapshots.delete(reservationId);
      if (grantUnspent && (priced?.costUsd ?? 0) > 0) {
        grantUnspent = !(await bestEffort(
          "record the first credit grant spend",
          claimFirstGrantSpend(prisma, membership.organizationId),
        ));
        if (!grantUnspent) analytics?.capture(scope.userId, { name: "model_credit_grant_spent" });
      }
      return priced ?? undefined;
    },
    onRequestId: async (id, providerRequestId) => {
      await prisma.billingEntry.updateMany({
        where: { id, providerRequestId: null },
        data: { providerRequestId },
      });
    },
  };
}
