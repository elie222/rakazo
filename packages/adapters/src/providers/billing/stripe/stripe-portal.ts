import type { BillingProvider, BillingSubscriptionSnapshot } from "@rakazo/adapter-kit";
import { subscriptionLive } from "@rakazo/core";
import { z } from "zod";

const sessionSchema = z.object({ url: z.string().min(1) });

type StripeRequest = (
  method: "POST",
  path: string,
  params: Record<string, unknown>,
) => Promise<unknown>;

export async function stripePortal(
  request: StripeRequest,
  currentSubscription: () => Promise<
    | {
        subscription: { id: string };
        status: BillingSubscriptionSnapshot["status"];
      }
    | undefined
  >,
  input: Parameters<BillingProvider["createPortal"]>[0],
) {
  const open = async (flow?: Record<string, unknown>) => {
    const session = await request("POST", "/v1/billing_portal/sessions", {
      customer: input.customerId,
      return_url: input.returnUrl,
      flow_data: flow,
    });
    return { url: sessionSchema.parse(session).url };
  };
  const current = input.flow === "cancel" ? await currentSubscription() : undefined;
  if (!current || !subscriptionLive(current.status)) return open();
  const cancel = {
    type: "subscription_cancel",
    subscription_cancel: { subscription: current.subscription.id },
  };
  return open(cancel).catch((error: unknown) => {
    // 400: cancelling is off in the portal settings, or nothing is left to cancel. 404: gone.
    const { status } = error as { status?: number };
    if (status !== 400 && status !== 404) throw error;
    return open();
  });
}
