import { generateKeyPairSync } from "node:crypto";
import type { StorePlanGeneration } from "@rakazo/contracts";
import { APP_STORE_OWN_KEY, APP_STORE_STANDARD, APP_STORE_TOKEN_PREFIX } from "@rakazo/contracts";
import { DAY_MS } from "@rakazo/core";
import type { AppStoreBillingConfig } from "./app-store-billing.js";

interface AppStoreRecord {
  environment: "Production" | "Sandbox";
  /** Apple's subscription status: 1 active, 2 expired, 3 billing retry, 4 grace period, 5 revoked. */
  status: number;
  productId: string;
  accountId?: string;
  purchaseDate: number;
  expiresDate: number;
  gracePeriodExpiresDate?: number;
  revocationDate?: number;
  autoRenew: boolean;
  freeTrial: boolean;
}

/** In-process Apple substitute for the App Store Server API. */
export class AppStoreEmulator {
  readonly bundleId = "com.example.app";
  readonly subscriptions = new Map<string, AppStoreRecord>();
  private readonly key = generateKeyPairSync("ec", { namedCurve: "P-256" });

  constructor(private readonly now: () => number = Date.now) {}

  config(): AppStoreBillingConfig {
    return {
      issuerId: "issuer",
      keyId: "key",
      privateKey: this.key.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      bundleId: this.bundleId,
      fetch: this.fetch,
      now: this.now,
    };
  }

  /** A purchase the app launched with `accountId`; returns the token the app sends. */
  buy(
    id: string,
    input: Partial<AppStoreRecord> & {
      interval?: "month" | "year";
      plan?: StorePlanGeneration;
    } = {},
  ) {
    const { interval = "month", plan = "legacy", ...record } = input;
    const catalog = plan === "unified" ? APP_STORE_STANDARD : APP_STORE_OWN_KEY;
    this.subscriptions.set(id, {
      environment: "Production",
      status: 1,
      productId: catalog[record.freeTrial ? "trial" : "paid"][interval],
      purchaseDate: this.now(),
      expiresDate: this.now() + (record.freeTrial ? 7 : 30) * DAY_MS,
      autoRenew: true,
      freeTrial: false,
      ...record,
    });
    return `${APP_STORE_TOKEN_PREFIX}${id}`;
  }

  update(id: string, change: Partial<AppStoreRecord>) {
    const record = this.subscriptions.get(id);
    if (!record) throw new Error(`No App Store purchase ${id}`);
    Object.assign(record, change);
  }

  readonly fetch: typeof fetch = async (input) => {
    const url = new URL(String(input));
    const environment = {
      "api.storekit.apple.com": "Production",
      "api.storekit-sandbox.apple.com": "Sandbox",
    }[url.hostname];
    const id = /^\/inApps\/v1\/subscriptions\/(\d+)$/.exec(url.pathname)?.[1];
    if (!environment || !id) throw new Error(`Unexpected request ${url.href}`);
    const record = this.subscriptions.get(id);
    if (record?.environment !== environment)
      return Response.json({ errorCode: 4040010 }, { status: 404 });
    return Response.json({
      bundleId: this.bundleId,
      environment,
      data: [
        {
          lastTransactions: [
            {
              originalTransactionId: id,
              status: record.status,
              signedTransactionInfo: jws({
                originalTransactionId: id,
                productId: record.productId,
                purchaseDate: record.purchaseDate,
                expiresDate: record.expiresDate,
                appAccountToken: record.accountId,
                offerDiscountType: record.freeTrial ? "FREE_TRIAL" : undefined,
                revocationDate: record.revocationDate,
              }),
              signedRenewalInfo: jws({
                autoRenewStatus: record.autoRenew ? 1 : 0,
                gracePeriodExpiresDate: record.gracePeriodExpiresDate,
              }),
            },
          ],
        },
      ],
    });
  };
}

/** The adapter trusts the TLS response, so these carry no real signature. */
function jws(payload: object) {
  return `e30.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.AA`;
}
