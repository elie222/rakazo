import type { KeyObject } from "node:crypto";
import { createSign, generateKeyPairSync, verify } from "node:crypto";
import type { StorePlanGeneration } from "@rakazo/contracts";
import { GOOGLE_PLAY_OWN_KEY } from "@rakazo/contracts";
import type { GooglePlayBillingConfig } from "./google-play-billing.js";

const API_PATH = /^\/androidpublisher\/v3\/applications\/([^/]+)\/(purchases|orders)\/(.+)$/;
const GOOGLE_KEY_ID = "google-fake";

interface GooglePlayRecord {
  subscriptionState: string;
  accountId?: string;
  linkedPurchaseToken?: string;
  acknowledged: boolean;
  basePlanId: string;
  startTime: string;
  orderCreateTime?: string;
  servicePeriodStartTime: string;
  expiryTime: string;
  autoRenewEnabled: boolean;
  freeTrial: boolean;
}

/** In-process Google substitute for the Play Developer API, its sign-in and Pub/Sub's push tokens. */
export class GooglePlayEmulator {
  readonly packageName = "com.example.app";
  readonly pushAudience = "https://api.example.test/play";
  readonly subscriptions = new Map<string, GooglePlayRecord>();
  readonly requests: Array<{ method: string; path: string }> = [];
  private readonly serviceKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
  private readonly googleKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
  readonly serviceAccount = {
    clientEmail: "play@example.iam.gserviceaccount.com",
    privateKey: this.serviceKey.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
  private readonly accessToken = "play-access-token";

  constructor(private readonly now: () => number = Date.now) {}

  config(): GooglePlayBillingConfig {
    return {
      serviceAccount: this.serviceAccount,
      packageName: this.packageName,
      pushAudience: this.pushAudience,
      fetch: this.fetch,
      now: this.now,
    };
  }

  /** A purchase the app launched with `accountId`, unacknowledged as Play leaves it. */
  buy(
    token: string,
    input: {
      accountId?: string;
      interval?: "month" | "year";
      trial?: boolean;
      plan?: StorePlanGeneration | "immediate";
    } = {},
  ) {
    const startTime = new Date(this.now()).toISOString();
    const basePlans =
      input.plan === "immediate"
        ? GOOGLE_PLAY_OWN_KEY.immediateBasePlans
        : input.plan === "unified"
          ? GOOGLE_PLAY_OWN_KEY.unifiedBasePlans
          : GOOGLE_PLAY_OWN_KEY.basePlans;
    this.subscriptions.set(token, {
      subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
      accountId: input.accountId,
      acknowledged: false,
      basePlanId: basePlans[input.interval ?? "month"],
      startTime,
      servicePeriodStartTime: startTime,
      expiryTime: new Date(this.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      autoRenewEnabled: true,
      freeTrial: input.trial ?? false,
    });
  }

  update(token: string, change: Partial<GooglePlayRecord>) {
    const record = this.subscriptions.get(token);
    if (!record) throw new Error(`No Play purchase ${token}`);
    Object.assign(record, change);
  }

  /** A Pub/Sub push of a Real-time Developer Notification, signed as Pub/Sub signs it. */
  push(
    notification: Record<string, unknown>,
    claims: Partial<{ aud: string; email: string; iss: string }> = {},
  ): { raw: string; headers: Headers } {
    const data = Buffer.from(
      JSON.stringify({ version: "1.0", packageName: this.packageName, ...notification }),
    ).toString("base64");
    const issuedAt = Math.floor(this.now() / 1000);
    const token = sign(
      { alg: "RS256", kid: GOOGLE_KEY_ID, typ: "JWT" },
      {
        iss: "https://accounts.google.com",
        aud: this.pushAudience,
        email: this.serviceAccount.clientEmail,
        email_verified: true,
        iat: issuedAt,
        exp: issuedAt + 3600,
        ...claims,
      },
      this.googleKey.privateKey,
    );
    return {
      raw: JSON.stringify({ message: { data, messageId: "1" }, subscription: "rtdn" }),
      headers: new Headers({ authorization: `Bearer ${token}` }),
    };
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    this.requests.push({ method, path: url.pathname });
    if (url.href === "https://oauth2.googleapis.com/token") return this.signIn(String(init?.body));
    if (url.href === "https://www.googleapis.com/oauth2/v3/certs") {
      const jwk = this.googleKey.publicKey.export({ format: "jwk" });
      return Response.json({ keys: [{ ...jwk, kid: GOOGLE_KEY_ID, alg: "RS256", use: "sig" }] });
    }
    const match = url.hostname === "androidpublisher.googleapis.com" && API_PATH.exec(url.pathname);
    if (!match) throw new Error(`Unexpected request ${method} ${url.href}`);
    if (new Headers(init?.headers).get("authorization") !== `Bearer ${this.accessToken}`)
      return Response.json({ error: { code: 401 } }, { status: 401 });
    if (decodeURIComponent(match[1]!) !== this.packageName)
      return Response.json({ error: { code: 404 } }, { status: 404 });
    const path = decodeURIComponent(match[3]!);
    if (match[2] === "orders" && method === "GET") {
      const order = [...this.subscriptions.values()].find((record) => orderId(record) === path);
      if (!order) return Response.json({}, { status: 404 });
      return Response.json({
        createTime: order.orderCreateTime ?? order.servicePeriodStartTime,
        lineItems: [
          {
            productId: GOOGLE_PLAY_OWN_KEY.productId,
            subscriptionDetails: { servicePeriodStartTime: order.servicePeriodStartTime },
          },
        ],
      });
    }
    return this.purchases(method, path);
  };

  private signIn(body: string) {
    const assertion = new URLSearchParams(body).get("assertion") ?? "";
    const [header, payload, signature] = assertion.split(".");
    const valid =
      header &&
      payload &&
      signature &&
      verify(
        "RSA-SHA256",
        Buffer.from(`${header}.${payload}`),
        this.serviceKey.publicKey,
        Buffer.from(signature, "base64url"),
      );
    if (!valid) return Response.json({ error: "invalid_grant" }, { status: 400 });
    return Response.json({ access_token: this.accessToken, expires_in: 3600 });
  }

  private purchases(method: string, path: string) {
    const read = /^subscriptionsv2\/tokens\/(.+)$/.exec(path);
    if (read && method === "GET") {
      const record = this.subscriptions.get(read[1]!);
      return record
        ? Response.json(subscriptionPurchaseV2(record))
        : Response.json({ error: { code: 404 } }, { status: 404 });
    }
    const action = /^subscriptions\/([^/]+)\/tokens\/(.+):(acknowledge|cancel)$/.exec(path);
    const record = action && this.subscriptions.get(action[2]!);
    if (!action || method !== "POST" || action[1] !== GOOGLE_PLAY_OWN_KEY.productId || !record)
      return Response.json({ error: { code: 404 } }, { status: 404 });
    if (action[3] === "acknowledge") record.acknowledged = true;
    else {
      record.autoRenewEnabled = false;
      record.subscriptionState = "SUBSCRIPTION_STATE_CANCELED";
    }
    return Response.json({});
  }
}

function orderId(record: GooglePlayRecord) {
  return `order-${Date.parse(record.servicePeriodStartTime)}`;
}

function subscriptionPurchaseV2(record: GooglePlayRecord) {
  return {
    kind: "androidpublisher#subscriptionPurchaseV2",
    subscriptionState: record.subscriptionState,
    startTime: record.startTime,
    ...(record.linkedPurchaseToken ? { linkedPurchaseToken: record.linkedPurchaseToken } : {}),
    acknowledgementState: record.acknowledged
      ? "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED"
      : "ACKNOWLEDGEMENT_STATE_PENDING",
    ...(record.accountId
      ? { externalAccountIdentifiers: { obfuscatedExternalAccountId: record.accountId } }
      : {}),
    lineItems: [
      {
        productId: GOOGLE_PLAY_OWN_KEY.productId,
        latestSuccessfulOrderId: orderId(record),
        expiryTime: record.expiryTime,
        // Play can omit the false flag when a subscriber cancels.
        autoRenewingPlan: record.autoRenewEnabled ? { autoRenewEnabled: true } : {},
        offerDetails: { basePlanId: record.basePlanId },
        offerPhase: record.freeTrial ? { freeTrial: {} } : { basePrice: {} },
      },
    ],
  };
}

function sign(header: object, claims: object, key: KeyObject) {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = `${encode(header)}.${encode(claims)}`;
  return `${unsigned}.${createSign("RSA-SHA256").update(unsigned).sign(key, "base64url")}`;
}
