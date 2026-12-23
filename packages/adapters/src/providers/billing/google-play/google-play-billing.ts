import type { KeyObject } from "node:crypto";
import { createHash, createPublicKey, createSign, verify } from "node:crypto";
import type {
  BillingSubscriptionSnapshot,
  BillingSubscriptionStatus,
  StoreBillingProvider,
  StorePurchase,
} from "@rakazo/adapter-kit";
import { BILLING_REQUEST_TIMEOUT_MS } from "@rakazo/adapter-kit";
import type { ByokInterval } from "@rakazo/contracts";
import {
  APP_STORE_TOKEN_PREFIX,
  byokTierPriceCents,
  GOOGLE_PLAY_OWN_KEY,
  googlePlaySubscriptionsUrl,
} from "@rakazo/contracts";
import { readBoundedJsonResponse } from "@rakazo/core";
import { z } from "zod";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const API_BASE = "https://androidpublisher.googleapis.com/androidpublisher/v3/applications";
const CERTS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const SCOPE = "https://www.googleapis.com/auth/androidpublisher";
const PUSH_ISSUERS = new Set(["accounts.google.com", "https://accounts.google.com"]);
const MAX_RESPONSE_BYTES = 1024 * 1024;
const CLOCK_SKEW_MS = 5 * 60 * 1000;
const CERTS_TTL_MS = 60 * 60 * 1000;
/** A push signed by a key not yet fetched refetches the keys at most this often. */
const CERTS_REFETCH_MS = 60 * 1000;
/** RTDN's productType for a subscription in a voided purchase notification. */
const VOIDED_SUBSCRIPTION = 1;

export interface GooglePlayBillingConfig {
  /** The service account Play Console grants access to; it also signs the Pub/Sub pushes. */
  serviceAccount: { clientEmail: string; privateKey: string };
  packageName: string;
  /** The audience the Pub/Sub push subscription puts in its token. */
  pushAudience: string;
  fetch?: typeof fetch;
  now?: () => number;
}

const tokenSchema = z.object({ access_token: z.string().min(1), expires_in: z.number() });
const certsSchema = z.object({
  keys: z.array(z.object({ kid: z.string(), kty: z.literal("RSA"), n: z.string(), e: z.string() })),
});
const subscriptionSchema = z.object({
  subscriptionState: z.string(),
  startTime: z.string().optional(),
  linkedPurchaseToken: z.string().optional(),
  acknowledgementState: z.string().optional(),
  externalAccountIdentifiers: z
    .object({ obfuscatedExternalAccountId: z.string().optional() })
    .optional(),
  lineItems: z
    .array(
      z.object({
        productId: z.string(),
        latestSuccessfulOrderId: z.string().min(1).optional(),
        expiryTime: z.string().optional(),
        autoRenewingPlan: z.object({ autoRenewEnabled: z.boolean().optional() }).optional(),
        offerDetails: z.object({ basePlanId: z.string() }).optional(),
        offerPhase: z.object({ freeTrial: z.object({}).optional() }).optional(),
      }),
    )
    .default([]),
});
type GoogleSubscription = z.infer<typeof subscriptionSchema>;
const pushSchema = z.object({ message: z.object({ data: z.string() }) });
const notificationSchema = z.object({
  packageName: z.string(),
  subscriptionNotification: z.object({ purchaseToken: z.string().min(1) }).optional(),
  voidedPurchaseNotification: z
    .object({ purchaseToken: z.string().min(1), productType: z.number() })
    .optional(),
});
const pushClaimsSchema = z.object({
  iss: z.string(),
  aud: z.string(),
  exp: z.number(),
  iat: z.number(),
  email: z.string(),
  email_verified: z.boolean(),
});

/** The own-key plan sold through Google Play, read with the Play Developer API. */
export class GooglePlayBillingProvider implements StoreBillingProvider {
  private readonly fetch: typeof fetch;
  private readonly now: () => number;
  private accessToken: { value: string; expiresAt: number } | undefined;
  private certs: { keys: Map<string, KeyObject>; fetchedAt: number } | undefined;

  constructor(private readonly config: GooglePlayBillingConfig) {
    this.fetch = config.fetch ?? fetch;
    this.now = config.now ?? Date.now;
  }

  describe() {
    return {
      id: "google-play",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { store: "google-play" as const },
    };
  }

  manageUrl() {
    return googlePlaySubscriptionsUrl(this.config.packageName);
  }

  ownsToken(purchaseToken: string) {
    return !purchaseToken.startsWith(APP_STORE_TOKEN_PREFIX);
  }

  async readPurchase(purchaseToken: string): Promise<StorePurchase | null> {
    const response = await this.api(
      "GET",
      `purchases/subscriptionsv2/tokens/${encodeURIComponent(purchaseToken)}`,
    );
    // An unknown or malformed token.
    if (response.status === 404 || response.status === 410 || response.status === 400) {
      await response.body?.cancel();
      return null;
    }
    const subscription = subscriptionSchema.parse(await this.json(response));
    return {
      accountId: subscription.externalAccountIdentifiers?.obfuscatedExternalAccountId ?? null,
      linkedPurchaseToken: subscription.linkedPurchaseToken ?? null,
      acknowledged: subscription.acknowledgementState === "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
      snapshot: await ownKeySnapshot(purchaseToken, subscription, this.now(), (id) =>
        this.orderStart(id),
      ),
    };
  }

  private async orderStart(orderId: string) {
    const response = await this.api("GET", `orders/${encodeURIComponent(orderId)}`);
    const order = z
      .object({
        lineItems: z.array(
          z.object({
            productId: z.string(),
            subscriptionDetails: z.object({ servicePeriodStartTime: z.string() }).optional(),
          }),
        ),
      })
      .parse(await this.json(response));
    const item = order.lineItems.find((line) => line.productId === GOOGLE_PLAY_OWN_KEY.productId);
    return z.coerce.date().parse(item?.subscriptionDetails?.servicePeriodStartTime);
  }

  async acknowledge(purchaseToken: string) {
    await this.subscriptionAction(purchaseToken, "acknowledge");
  }

  async cancel(purchaseToken: string) {
    await this.subscriptionAction(purchaseToken, "cancel");
  }

  async parseNotification(raw: string, headers: Headers) {
    const bearer = headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
    if (!bearer || !(await this.authenticPush(bearer))) return null;
    const push = pushSchema.safeParse(parseJson(raw));
    if (!push.success) return "ignored" as const;
    const notification = notificationSchema.safeParse(
      parseJson(Buffer.from(push.data.message.data, "base64").toString("utf8")),
    );
    if (!notification.success || notification.data.packageName !== this.config.packageName)
      return "ignored" as const;
    const { subscriptionNotification, voidedPurchaseNotification } = notification.data;
    if (subscriptionNotification) return { purchaseToken: subscriptionNotification.purchaseToken };
    if (voidedPurchaseNotification?.productType === VOIDED_SUBSCRIPTION)
      return { purchaseToken: voidedPurchaseNotification.purchaseToken };
    return "ignored" as const;
  }

  private async subscriptionAction(purchaseToken: string, action: "acknowledge" | "cancel") {
    const path = `purchases/subscriptions/${GOOGLE_PLAY_OWN_KEY.productId}/tokens/${encodeURIComponent(purchaseToken)}:${action}`;
    const response = await this.api("POST", path, "{}");
    await response.body?.cancel();
  }

  private async api(method: "GET" | "POST", path: string, body?: string) {
    const response = await this.fetch(
      `${API_BASE}/${encodeURIComponent(this.config.packageName)}/${path}`,
      {
        method,
        headers: {
          authorization: `Bearer ${await this.token()}`,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        body,
        signal: AbortSignal.timeout(BILLING_REQUEST_TIMEOUT_MS),
      },
    );
    if (response.ok || (method === "GET" && [400, 404, 410].includes(response.status)))
      return response;
    await response.body?.cancel();
    throw new Error(`Google Play ${method} ${path.split("/")[0]} failed with ${response.status}`);
  }

  private async json(response: Response): Promise<unknown> {
    return readBoundedJsonResponse(response, MAX_RESPONSE_BYTES);
  }

  /** An access token for the Play Developer API, from a JWT the service account signs. */
  private async token(): Promise<string> {
    const now = this.now();
    if (this.accessToken && this.accessToken.expiresAt > now) return this.accessToken.value;
    const issuedAt = Math.floor(now / 1000);
    const assertion = signJwt(
      {
        iss: this.config.serviceAccount.clientEmail,
        scope: SCOPE,
        aud: TOKEN_URL,
        iat: issuedAt,
        exp: issuedAt + 3600,
      },
      this.config.serviceAccount.privateKey,
    );
    const response = await this.fetch(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion,
      }).toString(),
      signal: AbortSignal.timeout(BILLING_REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Google service account sign-in failed with ${response.status}`);
    }
    const token = tokenSchema.parse(await this.json(response));
    // Refreshed a minute early, so no request carries a token that expires on the way.
    this.accessToken = {
      value: token.access_token,
      expiresAt: now + (token.expires_in - 60) * 1000,
    };
    return token.access_token;
  }

  /**
   * Pub/Sub signs each push with a Google ID token for the push subscription's service account.
   * Any Google account can mint one for any audience, so the account is checked too.
   */
  private async authenticPush(jwt: string): Promise<boolean> {
    const [header, payload, signature, ...rest] = jwt.split(".");
    if (!header || !payload || !signature || rest.length) return false;
    const parsedHeader = z
      .object({ alg: z.literal("RS256"), kid: z.string() })
      .safeParse(parseJson(base64UrlText(header)));
    if (!parsedHeader.success) return false;
    const key = await this.signingKey(parsedHeader.data.kid);
    if (
      !key ||
      !verify(
        "RSA-SHA256",
        Buffer.from(`${header}.${payload}`),
        key,
        Buffer.from(signature, "base64url"),
      )
    )
      return false;
    const claims = pushClaimsSchema.safeParse(parseJson(base64UrlText(payload)));
    if (!claims.success) return false;
    const now = this.now();
    return (
      PUSH_ISSUERS.has(claims.data.iss) &&
      claims.data.aud === this.config.pushAudience &&
      claims.data.email === this.config.serviceAccount.clientEmail &&
      claims.data.email_verified &&
      claims.data.exp * 1000 > now - CLOCK_SKEW_MS &&
      claims.data.iat * 1000 < now + CLOCK_SKEW_MS
    );
  }

  private async signingKey(kid: string): Promise<KeyObject | undefined> {
    const now = this.now();
    const cached = this.certs?.keys.get(kid);
    if (cached && this.certs && now - this.certs.fetchedAt < CERTS_TTL_MS) return cached;
    if (this.certs && now - this.certs.fetchedAt < CERTS_REFETCH_MS) return cached;
    const response = await this.fetch(CERTS_URL, {
      signal: AbortSignal.timeout(BILLING_REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Google signing keys could not be read: ${response.status}`);
    }
    const { keys } = certsSchema.parse(await this.json(response));
    this.certs = {
      fetchedAt: now,
      keys: new Map(keys.map((jwk) => [jwk.kid, createPublicKey({ key: jwk, format: "jwk" })])),
    };
    return this.certs.keys.get(kid);
  }
}

/** The own-key plan in a Play subscription, or null when it holds none. */
async function ownKeySnapshot(
  purchaseToken: string,
  subscription: GoogleSubscription,
  now: number,
  orderStart: (orderId: string) => Promise<Date>,
): Promise<BillingSubscriptionSnapshot | null> {
  const item = subscription.lineItems.find(
    (line) => line.productId === GOOGLE_PLAY_OWN_KEY.productId,
  );
  const interval = item && basePlanInterval(item.offerDetails?.basePlanId);
  if (!item || !interval) return null;
  const expiresAt = item.expiryTime ? new Date(item.expiryTime) : null;
  if (expiresAt && !Number.isFinite(expiresAt.getTime())) return null;
  const unexpired = expiresAt !== null && expiresAt.getTime() > now;
  const trial = item.offerPhase?.freeTrial !== undefined;
  const status = playStatus(subscription.subscriptionState, unexpired, trial);
  if (!status) return null;
  const access = status === "active" || status === "trialing";
  // The subscription start stays fixed across renewals. Each successful order funds a new period.
  const currentPeriodStartsAt = !access
    ? null
    : trial
      ? z.coerce.date().parse(subscription.startTime)
      : await orderStart(z.string().min(1).parse(item.latestSuccessfulOrderId));
  const paid =
    access && !trial && subscription.subscriptionState !== "SUBSCRIPTION_STATE_IN_GRACE_PERIOD";
  return {
    // Subscription ids can reach analytics. Keep the purchase credential out of them.
    subscriptionId: `play_${createHash("sha256").update(purchaseToken).digest("hex")}`,
    subscriptionItemId: item.productId,
    priceId: `${item.productId}:${item.offerDetails!.basePlanId}`,
    status,
    seats: 1,
    trialEndsAt: trial ? expiresAt : null,
    currentPeriodStartsAt,
    currentPeriodEndsAt: expiresAt,
    cancelAtPeriodEnd:
      access &&
      (subscription.subscriptionState === "SUBSCRIPTION_STATE_CANCELED" ||
        item.autoRenewingPlan?.autoRenewEnabled === false),
    endedAt: status === "canceled" ? expiresAt : null,
    ...(paid && currentPeriodStartsAt ? { paidAt: currentPeriodStartsAt } : {}),
    byokPlan: true,
    // The USD tier price determines allowances only. Play sets the local charge.
    byokPriceCents: byokTierPriceCents("standard", interval) ?? undefined,
    byokInterval: interval,
    byokTier: "standard",
  };
}

function basePlanInterval(basePlanId: string | undefined): ByokInterval | null {
  const plans = GOOGLE_PLAY_OWN_KEY.basePlans;
  return basePlanId === plans.month ? "month" : basePlanId === plans.year ? "year" : null;
}

/** Play keeps access through a grace period and after a cancellation until the period ends. */
function playStatus(
  state: string,
  unexpired: boolean,
  trial: boolean,
): BillingSubscriptionStatus | null {
  const live = trial ? "trialing" : "active";
  switch (state) {
    case "SUBSCRIPTION_STATE_ACTIVE":
    case "SUBSCRIPTION_STATE_IN_GRACE_PERIOD":
    case "SUBSCRIPTION_STATE_CANCELED":
      return unexpired ? live : "canceled";
    case "SUBSCRIPTION_STATE_ON_HOLD":
      return "past_due";
    case "SUBSCRIPTION_STATE_PAUSED":
      return "paused";
    case "SUBSCRIPTION_STATE_PENDING":
      return "incomplete";
    case "SUBSCRIPTION_STATE_EXPIRED":
    case "SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED":
      return "canceled";
    default:
      return null;
  }
}

function signJwt(claims: Record<string, unknown>, privateKey: string): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode(claims)}`;
  const signature = createSign("RSA-SHA256").update(unsigned).sign(privateKey, "base64url");
  return `${unsigned}.${signature}`;
}

function base64UrlText(value: string) {
  return Buffer.from(value, "base64url").toString("utf8");
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function googlePlayBillingConfigFromEnv(env: {
  storeBillingConfig?: string;
}): GooglePlayBillingConfig | undefined {
  if (!env.storeBillingConfig?.trim()) return undefined;
  const parsed = z
    .object({
      client_email: z.string().email(),
      private_key: z.string().min(1),
      packageName: z.string().min(1),
      pushAudience: z.string().url(),
    })
    .safeParse(parseJson(env.storeBillingConfig));
  if (!parsed.success)
    throw new Error(
      "Invalid STORE_BILLING_CONFIG. Expected a service account JSON key with packageName and pushAudience.",
    );
  const { client_email, private_key, packageName, pushAudience } = parsed.data;
  return {
    serviceAccount: { clientEmail: client_email, privateKey: private_key },
    packageName,
    pushAudience,
  };
}
