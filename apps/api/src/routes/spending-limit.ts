import { ClientError } from "@rakazo/core";
import { recentPayments, savePaymentPasskey, saveSpendingLimit, spendingStatus } from "@rakazo/db";
import { paymentPasskeyRequest, requirePaymentPasskey } from "../auth/payment-passkey.js";
import type { RouterContext } from "./context.js";

/** The account's spending limit. Only the user sets it; bots have no tool for it. */
export function spendingLimitRoutes(ctx: RouterContext) {
  const { deps, authed } = ctx;
  return {
    spendingLimit: {
      get: authed.spendingLimit.get.handler(({ context }) =>
        spendingStatus(deps.prisma, context.actor.userId),
      ),
      set: authed.spendingLimit.set.handler(async ({ context, input }) => {
        await saveSpendingLimit(deps.prisma, context.actor.userId, input.limit);
        return spendingStatus(deps.prisma, context.actor.userId);
      }),
      payments: authed.spendingLimit.payments.handler(({ context }) =>
        recentPayments(deps.prisma, context.actor.userId),
      ),
    },
    paymentPasskey: {
      options: authed.paymentPasskey.options.handler(async ({ context, input }) => {
        const { userId, spaceId } = context.actor;
        if ("approvalId" in input) {
          // Only the card's own user answers it, so only they are asked for a passkey.
          const pending = await deps.prisma.externalEffect.findFirst({
            where: { id: input.approvalId, spaceId, status: "intended", run: { userId } },
            select: { id: true },
          });
          if (!pending) throw new ClientError("NOT_FOUND", "This card is no longer waiting.");
        }
        return paymentPasskeyRequest(deps, userId, input);
      }),
      set: authed.paymentPasskey.set.handler(async ({ context, input }) => {
        const { userId } = context.actor;
        const checkedSince = await requirePaymentPasskey(
          deps,
          userId,
          { on: input.on },
          input.passkey,
        );
        await savePaymentPasskey(deps.prisma, userId, input.on, checkedSince);
        return spendingStatus(deps.prisma, userId);
      }),
    },
  };
}
