import type { KeyObject } from "node:crypto";
import {
  createECDH,
  createHash,
  createHmac,
  createPrivateKey,
  randomUUID,
  sign,
} from "node:crypto";
import type { NotificationMessage } from "@rakazo/adapter-kit";
import { chatAlertNeedsAttention } from "@rakazo/contracts";
import {
  cancelResponseBody,
  deadlineSignal,
  isRetryableError,
  parseRetryAfter,
  retry,
} from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { isEgressRefused } from "../../../network/network-address.js";
import { capped, expoPushData } from "../../../notifications/expo-push.js";
import { createPublicOnlyFetch, WebHttpError } from "../../../web/web-ssrf.js";
import type { WebPushSubscription } from "./web-push-encryption.js";
import { encryptWebPush } from "./web-push-encryption.js";

/** Push services accept 4096 encrypted bytes; these leave room for the ids in any script. */
const MAX_TITLE_CHARS = 100;
const MAX_BODY_CHARS = 180;
/** How long the push service keeps an alert for a device that is off or offline. */
const KEEP_FOR_OFFLINE_DEVICE_S = 24 * 60 * 60;
/** Push services refuse a token that lasts more than a day. */
const TOKEN_LIFETIME_S = 12 * 60 * 60;
const REQUEST_TIMEOUT_MS = 15_000;
/** Covers every try, so a long Retry-After gives up instead of holding the alert. */
const SEND_TIMEOUT_MS = 60_000;

export type WebPushConfig = {
  encryptionKey: string;
  /** The deployment's https origin, which tells push services whom to contact. */
  webOrigin: string;
};

/** Sends alerts to browsers with standard Web Push (RFC 8030, 8291 and 8292). */
export class WebPushProvider {
  /** What a browser subscribes with, base64url. */
  readonly publicKey: string;
  private readonly privateKey: KeyObject;

  constructor(
    private readonly config: WebPushConfig,
    // The browser supplies the address, so it is untrusted.
    private readonly fetch: typeof globalThis.fetch = createPublicOnlyFetch(),
  ) {
    // Derived, so the API and the worker agree without storing another secret.
    const secret = createHmac("sha256", config.encryptionKey)
      .update("rakazo:web-push-vapid:v1")
      .digest();
    const pair = createECDH("prime256v1");
    pair.setPrivateKey(secret);
    const point = pair.getPublicKey();
    this.publicKey = point.toString("base64url");
    this.privateKey = createPrivateKey({
      format: "jwk",
      key: {
        kty: "EC",
        crv: "P-256",
        d: secret.toString("base64url"),
        x: point.subarray(1, 33).toString("base64url"),
        y: point.subarray(33).toString("base64url"),
      },
    });
  }

  /** `invalid` means the browser dropped the subscription. Failures are logged, never thrown. */
  async send(
    subscription: WebPushSubscription,
    message: NotificationMessage,
    spaceId: string,
  ): Promise<"sent" | "invalid" | "failed"> {
    try {
      const endpoint = URL.parse(subscription.endpoint);
      if (endpoint?.protocol !== "https:") throw new Error("Web push address must use https.");
      const urgent = chatAlertNeedsAttention(message.kind) && message.attention !== false;
      const body = encryptWebPush(
        subscription,
        JSON.stringify({
          title: capped(message.title, MAX_TITLE_CHARS),
          body: capped(message.body, MAX_BODY_CHARS),
          badge: message.badge,
          externalConversationId: message.externalConversationId,
          // Without the sender's picture, which would not fit.
          ...expoPushData({ ...message, sender: undefined }, spaceId, randomUUID()),
        }),
      );
      const headers = {
        authorization: `vapid t=${this.token(endpoint.origin)}, k=${this.publicKey}`,
        "content-encoding": "aes128gcm",
        "content-type": "application/octet-stream",
        ttl: String(KEEP_FOR_OFFLINE_DEVICE_S),
        urgency: urgent ? "high" : "normal",
        // Replaces an undelivered alert of the same chat and kind.
        topic: createHash("sha256")
          .update(`${message.threadId}:${message.kind}`)
          .digest("base64url")
          .slice(0, 32),
      };
      const deadline = deadlineSignal(SEND_TIMEOUT_MS);
      await retry(
        async () => {
          const response = await this.fetch(endpoint, {
            method: "POST",
            headers,
            body,
            signal: deadlineSignal(REQUEST_TIMEOUT_MS, deadline),
          });
          cancelResponseBody(response);
          if (!response.ok)
            throw new WebHttpError(
              response.status,
              parseRetryAfter(response.headers.get("retry-after")),
            );
        },
        {
          attempts: 3,
          signal: deadline,
          retryable: (error) => !isEgressRefused(error) && isRetryableError(error),
        },
      );
      return "sent";
    } catch (error) {
      if (error instanceof WebHttpError && (error.status === 404 || error.status === 410))
        return "invalid";
      getLogger().warn("web.push_failed", { error });
      return "failed";
    }
  }

  private token(audience: string): string {
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const unsigned = `${encode({ typ: "JWT", alg: "ES256" })}.${encode({
      aud: audience,
      exp: Math.floor(Date.now() / 1000) + TOKEN_LIFETIME_S,
      sub: this.config.webOrigin,
    })}`;
    const signature = sign("sha256", Buffer.from(unsigned), {
      key: this.privateKey,
      dsaEncoding: "ieee-p1363",
    });
    return `${unsigned}.${signature.toString("base64url")}`;
  }
}
