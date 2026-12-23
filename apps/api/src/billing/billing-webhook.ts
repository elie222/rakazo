import type { BillingProvider, StoreBillingProvider } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import { EXACT_BILLING_CALLBACK_URL, MOBILE_BILLING_CALLBACK_URL } from "@rakazo/contracts";
import { getLogger } from "@rakazo/logging";
import type { Hono } from "hono";
import { readBoundedBody } from "../http/http-body.js";
import type { BillingService } from "./billing.js";
import { BILLING_RETURN_PATH } from "./billing.js";

export const BILLING_WEBHOOK_PATH = "/api/v1/billing/webhook";
export const STORE_WEBHOOK_PATH = "/api/v1/billing/store/webhook";
const APP_STORE_WEBHOOK_PATH = "/api/v1/billing/store/app-store/webhook";
export const BILLING_WEBHOOK_MAX_BODY_BYTES = 512 * 1024;

export function mountBillingRoutes(
  app: Hono,
  deps: {
    billing: BillingService;
    provider: Pick<BillingProvider, "parseWebhook" | "customerForPayment">;
    stores: StoreBillingProvider[];
    webOrigin: string;
    authenticate: (request: Request) => Promise<Actor | null>;
  },
): void {
  for (const store of deps.stores) {
    const path =
      store.describe().capabilities.store === "app-store"
        ? APP_STORE_WEBHOOK_PATH
        : STORE_WEBHOOK_PATH;
    app.post(path, async (c) => {
      const raw = await readBoundedBody(c.req.raw, BILLING_WEBHOOK_MAX_BODY_BYTES);
      if (raw === null) return c.json({ error: "Payload too large" }, 413);
      try {
        const event = await store.parseNotification(raw, c.req.raw.headers);
        if (!event) return c.json({ error: "Invalid signature" }, 401);
        if (event !== "ignored") await deps.billing.syncStorePurchase(event.purchaseToken);
        return c.json({ ok: true });
      } catch {
        // A failed delivery must be retried. Provider errors may contain purchase credentials.
        getLogger().warn("store subscription sync failed");
        return c.json({ error: "Sync failed" }, 503);
      }
    });
  }

  // The payload only names the customer; sync re-reads the subscription from the provider.
  app.post(BILLING_WEBHOOK_PATH, async (c) => {
    const raw = await readBoundedBody(c.req.raw, BILLING_WEBHOOK_MAX_BODY_BYTES);
    if (raw === null) return c.json({ error: "Payload too large" }, 413);
    const parsed = deps.provider.parseWebhook(raw, c.req.raw.headers);
    if (parsed === null) return c.json({ error: "Invalid signature" }, 400);
    if (parsed === "ignored") return c.json({ ok: true });
    let customerId: string | null;
    try {
      customerId =
        "customerId" in parsed
          ? parsed.customerId
          : await deps.provider.customerForPayment(parsed.paymentId);
      if (customerId) await deps.billing.sync(customerId);
    } catch (error) {
      // A non-2xx makes the provider retry the delivery.
      getLogger().error("billing webhook sync failed", error);
      return c.json({ error: "Sync failed" }, 500);
    }
    if (!customerId) return c.json({ ok: true });
    try {
      await deps.billing.reportPartnerSales(customerId);
    } catch (error) {
      // Withdrawing a partner payout on a refunded payment must not be dropped, so the delivery is
      // retried, as it is when its payments could not be read.
      getLogger().error("partner program reconciliation failed", error);
      return c.json({ error: "Partner program sync failed" }, 500);
    }
    return c.json({ ok: true });
  });

  app.get(BILLING_RETURN_PATH, async (c) => {
    // The in-app browser has no session; the app refreshes billing once it is back.
    const client = c.req.query("client");
    if (client === "mobile") return c.redirect(MOBILE_BILLING_CALLBACK_URL, 303);
    if (client === "exact") return c.redirect(EXACT_BILLING_CALLBACK_URL, 303);
    const actor = await deps.authenticate(c.req.raw);
    if (!actor) return c.redirect(deps.webOrigin, 303);
    try {
      await deps.billing.syncForActor(actor);
    } catch (error) {
      // The webhook still delivers the change; the app shows the paywall until it lands.
      getLogger().error("billing return sync failed", error);
    }
    return c.redirect(`${deps.webOrigin}/app`, 303);
  });
}
