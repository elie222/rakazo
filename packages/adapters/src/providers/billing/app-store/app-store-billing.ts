import { createHash, sign, verify, X509Certificate } from "node:crypto";
import type {
  BillingSubscriptionSnapshot,
  BillingSubscriptionStatus,
  StoreBillingProvider,
  StorePurchase,
} from "@rakazo/adapter-kit";
import { BILLING_REQUEST_TIMEOUT_MS } from "@rakazo/adapter-kit";
import type { ByokInterval } from "@rakazo/contracts";
import {
  APP_STORE_OWN_KEY,
  APP_STORE_SUBSCRIPTIONS_URL,
  APP_STORE_TOKEN_PREFIX,
  byokTierPriceCents,
} from "@rakazo/contracts";
import { readBoundedJsonResponse } from "@rakazo/core";
import { z } from "zod";

const PRODUCTION_API = "https://api.storekit.apple.com";
/** TestFlight and App Review buy here, against the production server. */
const SANDBOX_API = "https://api.storekit-sandbox.apple.com";
const MAX_RESPONSE_BYTES = 1024 * 1024;
/** Apple Root CA - G3, from apple.com/certificateauthority. */
const APPLE_ROOT_FINGERPRINT =
  "63:34:3A:BF:B8:9A:6A:03:EB:B5:7E:9B:3F:5F:A7:BE:7C:4F:5C:75:6F:30:17:B3:A8:C4:88:C3:65:3E:91:79";
/** DER of 1.2.840.113635.100.6.11.1. Apple's root also signs developers' own certificates. */
const RECEIPT_SIGNING_OID = Buffer.from("060a2a864886f76364060b01", "hex");

const STATUS = { active: 1, expired: 2, billingRetry: 3, gracePeriod: 4, revoked: 5 } as const;

export interface AppStoreBillingConfig {
  /** The In-App Purchase key from App Store Connect. */
  issuerId: string;
  keyId: string;
  privateKey: string;
  bundleId: string;
  rootFingerprint?: string;
  fetch?: typeof fetch;
  now?: () => number;
}

const statusesSchema = z.object({
  bundleId: z.string(),
  environment: z.string(),
  data: z.array(
    z.object({
      lastTransactions: z.array(
        z.object({
          originalTransactionId: z.string(),
          status: z.number(),
          signedTransactionInfo: z.string(),
          signedRenewalInfo: z.string(),
        }),
      ),
    }),
  ),
});
const transactionSchema = z.object({
  productId: z.string(),
  purchaseDate: z.number(),
  expiresDate: z.number(),
  appAccountToken: z.string().optional(),
  offerDiscountType: z.string().optional(),
  revocationDate: z.number().optional(),
});
const renewalSchema = z.object({
  autoRenewStatus: z.number().optional(),
  gracePeriodExpiresDate: z.number().optional(),
});
const notificationSchema = z.object({
  data: z.object({ bundleId: z.string(), signedTransactionInfo: z.string().optional() }).optional(),
});

/** The own-key plan sold through the App Store, read with the App Store Server API. */
export class AppStoreBillingProvider implements StoreBillingProvider {
  private readonly fetch: typeof fetch;
  private readonly now: () => number;

  constructor(private readonly config: AppStoreBillingConfig) {
    this.fetch = config.fetch ?? fetch;
    this.now = config.now ?? Date.now;
  }

  describe() {
    return {
      id: "app-store",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { store: "app-store" as const },
    };
  }

  manageUrl() {
    return APP_STORE_SUBSCRIPTIONS_URL;
  }

  ownsToken(purchaseToken: string) {
    return purchaseToken.startsWith(APP_STORE_TOKEN_PREFIX);
  }

  async readPurchase(purchaseToken: string): Promise<StorePurchase | null> {
    const id = purchaseToken.slice(APP_STORE_TOKEN_PREFIX.length);
    if (!this.ownsToken(purchaseToken) || !/^\d{1,32}$/.test(id)) return null;
    const response =
      (await this.statuses(PRODUCTION_API, id)) ?? (await this.statuses(SANDBOX_API, id));
    if (!response || response.bundleId !== this.config.bundleId) return null;
    const latest = response.data
      .flatMap((group) => group.lastTransactions)
      .find((item) => item.originalTransactionId === id);
    if (!latest) return null;
    // Read from Apple over TLS, so these need no signature check of their own.
    const transaction = transactionSchema.parse(jwsPayload(latest.signedTransactionInfo));
    const renewal = renewalSchema.parse(jwsPayload(latest.signedRenewalInfo));
    return {
      accountId: transaction.appAccountToken?.toLowerCase() ?? null,
      linkedPurchaseToken: null,
      // The app finishes the transaction once this server has recorded it.
      acknowledged: true,
      snapshot: ownKeySnapshot(id, latest.status, transaction, renewal, {
        sandbox: response.environment !== "Production",
        now: this.now(),
      }),
    };
  }

  async acknowledge() {}

  async parseNotification(raw: string) {
    const body = z.object({ signedPayload: z.string() }).safeParse(parseJson(raw));
    if (!body.success || !this.authentic(body.data.signedPayload)) return null;
    const notification = notificationSchema.safeParse(jwsPayload(body.data.signedPayload));
    const data = notification.data?.data;
    if (!data?.signedTransactionInfo || data.bundleId !== this.config.bundleId)
      return "ignored" as const;
    const transaction = z
      .object({ originalTransactionId: z.string().min(1) })
      .safeParse(jwsPayload(data.signedTransactionInfo));
    if (!transaction.success) return "ignored" as const;
    return { purchaseToken: `${APP_STORE_TOKEN_PREFIX}${transaction.data.originalTransactionId}` };
  }

  /** Null when this environment does not know the transaction. */
  private async statuses(base: string, id: string) {
    const response = await this.fetch(`${base}/inApps/v1/subscriptions/${id}`, {
      headers: { authorization: `Bearer ${this.token()}` },
      signal: AbortSignal.timeout(BILLING_REQUEST_TIMEOUT_MS),
    });
    if (response.ok)
      return statusesSchema.parse(await readBoundedJsonResponse(response, MAX_RESPONSE_BYTES));
    await response.body?.cancel();
    if (response.status === 404 || response.status === 400) return null;
    throw new Error(`App Store subscription read failed with ${response.status}`);
  }

  private token() {
    const issuedAt = Math.floor(this.now() / 1000);
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const unsigned = `${encode({ alg: "ES256", kid: this.config.keyId, typ: "JWT" })}.${encode({
      iss: this.config.issuerId,
      iat: issuedAt,
      exp: issuedAt + 300,
      aud: "appstoreconnect-v1",
      bid: this.config.bundleId,
    })}`;
    const signature = sign("sha256", Buffer.from(unsigned), {
      key: this.config.privateKey,
      dsaEncoding: "ieee-p1363",
    });
    return `${unsigned}.${signature.toString("base64url")}`;
  }

  /** Whether Apple signed the payload: its certificate chain ends at Apple's root. */
  private authentic(jws: string): boolean {
    const [header, payload, signature, ...rest] = jws.split(".");
    if (!header || !payload || !signature || rest.length) return false;
    const parsed = z
      .object({ alg: z.literal("ES256"), x5c: z.array(z.string()).length(3) })
      .safeParse(parseJson(Buffer.from(header, "base64url").toString("utf8")));
    if (!parsed.success) return false;
    try {
      const chain = parsed.data.x5c.map((der) => new X509Certificate(Buffer.from(der, "base64")));
      const [leaf, intermediate, root] = chain as [
        X509Certificate,
        X509Certificate,
        X509Certificate,
      ];
      const now = this.now();
      return (
        root.fingerprint256 === (this.config.rootFingerprint ?? APPLE_ROOT_FINGERPRINT) &&
        chain.every(
          (cert) => Date.parse(cert.validFrom) <= now && now <= Date.parse(cert.validTo),
        ) &&
        intermediate.ca &&
        intermediate.checkIssued(root) &&
        intermediate.verify(root.publicKey) &&
        leaf.checkIssued(intermediate) &&
        leaf.verify(intermediate.publicKey) &&
        leaf.raw.includes(RECEIPT_SIGNING_OID) &&
        verify(
          "sha256",
          Buffer.from(`${header}.${payload}`),
          { key: leaf.publicKey, dsaEncoding: "ieee-p1363" },
          Buffer.from(signature, "base64url"),
        )
      );
    } catch {
      // A malformed certificate is no proof.
      return false;
    }
  }
}

/** The own-key plan in an App Store subscription, or null when it holds another product. */
function ownKeySnapshot(
  originalTransactionId: string,
  storeStatus: number,
  transaction: z.infer<typeof transactionSchema>,
  renewal: z.infer<typeof renewalSchema>,
  { sandbox, now }: { sandbox: boolean; now: number },
): BillingSubscriptionSnapshot | null {
  const interval = productInterval(transaction.productId);
  if (!interval) return null;
  const trial = transaction.offerDiscountType === "FREE_TRIAL";
  const grace = storeStatus === STATUS.gracePeriod;
  const endsAt = new Date(
    grace ? (renewal.gracePeriodExpiresDate ?? transaction.expiresDate) : transaction.expiresDate,
  );
  // A failed first charge gets no grace: the trial is over and nothing has been paid.
  const status = subscriptionStatus(storeStatus, trial, endsAt.getTime() > now);
  if (!status) return null;
  const access = status === "active" || status === "trialing";
  return {
    subscriptionId: `apple_${createHash("sha256").update(originalTransactionId).digest("hex")}`,
    subscriptionItemId: transaction.productId,
    priceId: transaction.productId,
    status,
    seats: 1,
    trialEndsAt: trial ? new Date(transaction.expiresDate) : null,
    currentPeriodStartsAt: access ? new Date(transaction.purchaseDate) : null,
    currentPeriodEndsAt: endsAt,
    cancelAtPeriodEnd: access && renewal.autoRenewStatus === 0,
    endedAt:
      status === "canceled"
        ? new Date(transaction.revocationDate ?? transaction.expiresDate)
        : null,
    // Sandbox purchases cost nothing, so they never count as a payment.
    ...(status === "active" && !grace && !sandbox
      ? { paidAt: new Date(transaction.purchaseDate) }
      : {}),
    byokPlan: true,
    // The USD tier price determines allowances only. Apple sets the local charge.
    byokPriceCents: byokTierPriceCents("standard", interval) ?? undefined,
    byokInterval: interval,
    byokTier: "standard",
  };
}

function productInterval(productId: string): ByokInterval | null {
  const { trial, paid } = APP_STORE_OWN_KEY;
  if (productId === trial.month || productId === paid.month) return "month";
  if (productId === trial.year || productId === paid.year) return "year";
  return null;
}

function subscriptionStatus(
  status: number,
  trial: boolean,
  unexpired: boolean,
): BillingSubscriptionStatus | null {
  switch (status) {
    case STATUS.active:
      return unexpired ? (trial ? "trialing" : "active") : "canceled";
    case STATUS.gracePeriod:
      return trial || !unexpired ? "past_due" : "active";
    case STATUS.billingRetry:
      return "past_due";
    case STATUS.expired:
    case STATUS.revoked:
      return "canceled";
    default:
      return null;
  }
}

function jwsPayload(jws: string): unknown {
  return parseJson(Buffer.from(jws.split(".")[1] ?? "", "base64url").toString("utf8"));
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function appStoreBillingConfigFromEnv(env: {
  appStoreBillingConfig?: string;
}): AppStoreBillingConfig | undefined {
  if (!env.appStoreBillingConfig?.trim()) return undefined;
  const parsed = z
    .object({
      issuerId: z.string().min(1),
      keyId: z.string().min(1),
      privateKey: z.string().min(1),
      bundleId: z.string().min(1),
    })
    .safeParse(parseJson(env.appStoreBillingConfig));
  if (!parsed.success)
    throw new Error(
      "Invalid APP_STORE_BILLING_CONFIG. Expected JSON with issuerId, keyId, privateKey and bundleId.",
    );
  return parsed.data;
}
