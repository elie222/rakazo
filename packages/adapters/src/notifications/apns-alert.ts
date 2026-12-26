import type {
  AdapterContext,
  AdapterDescriptor,
  NotificationMessage,
  NotificationProvider,
} from "@rakazo/adapter-kit";
import type { ApnsTransport, ApnsVoipConfig } from "../calls/apns-voip.js";
import { ApnsClient } from "../calls/apns-voip.js";
import { credentialDigest } from "../secrets/credential-digest.js";
import type { PushTokenStore } from "./push-token-store.js";

/** Raw hex APNs device token (32+ bytes encoded as hex), distinct from ExponentPushToken[...]. */
const APNS_HEX_TOKEN = /^[0-9a-f]{64,200}$/i;

export function isApnsDeviceToken(token: string): boolean {
  return APNS_HEX_TOKEN.test(token.trim());
}

export type ApnsAlertOptions = {
  transport?: ApnsTransport;
  /** Returns whether notification sounds are enabled for the user (defaults to true). */
  notificationSounds?: (userId: string) => Promise<boolean>;
  /** Expiration window in seconds (defaults to 24 hours). */
  expirationSeconds?: number;
};

const DEFAULT_EXPIRATION_SECONDS = 24 * 60 * 60;

/**
 * Direct APNs alert push provider reusing the shared HTTP/2 `ApnsClient`.
 * Delivers standard iOS alert notifications without routing through Expo Push,
 * pruning tokens Apple marks as unregistered.
 */
export class ApnsAlertProvider implements NotificationProvider {
  private readonly client: ApnsClient;
  private readonly notificationSounds?: ApnsAlertOptions["notificationSounds"];
  private readonly expirationSeconds: number;

  constructor(
    private readonly tokens: PushTokenStore,
    config: ApnsVoipConfig,
    options: ApnsAlertOptions = {},
  ) {
    this.client = new ApnsClient(config, options.transport);
    this.notificationSounds = options.notificationSounds;
    this.expirationSeconds = options.expirationSeconds ?? DEFAULT_EXPIRATION_SECONDS;
  }

  describe(): AdapterDescriptor<{ push: boolean; email: boolean }> {
    return {
      id: "apns-alert",
      contractVersion: "1.0",
      adapterVersion: "0.1.0",
      capabilities: { push: true, email: false },
    };
  }

  async send(message: NotificationMessage, context: AdapterContext): Promise<void> {
    const records = await this.tokens.list(context.userId);
    const apnsTokens = records.map((r) => r.token.trim()).filter(isApnsDeviceToken);
    if (apnsTokens.length === 0) return;

    const soundEnabled = this.notificationSounds
      ? await this.notificationSounds(context.userId)
      : true;
    const expiration = Math.floor(Date.now() / 1000) + this.expirationSeconds;

    const aps: Record<string, unknown> = {
      alert: { title: message.title, body: message.body },
      "thread-id": message.threadId,
      ...(soundEnabled ? { sound: "default" } : {}),
      ...(message.badge !== undefined ? { badge: message.badge } : {}),
    };

    const payload: Record<string, unknown> = {
      aps,
      kind: message.kind,
      botId: message.botId,
      threadId: message.threadId,
      ...(message.runId ? { runId: message.runId } : {}),
      ...(message.groupId ? { groupId: message.groupId } : {}),
    };

    await Promise.all(
      apnsTokens.map(async (token) => {
        const result = await this.client.send(
          token,
          {
            topic: this.client.config.bundleId,
            pushType: "alert",
            priority: 10,
            expiration,
            body: payload,
          },
          "apns_alert.push_failed",
        );
        if (result === "invalid") {
          await this.tokens.remove(context.userId, credentialDigest(token));
        }
      }),
    );
  }
}
