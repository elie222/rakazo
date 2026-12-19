import { generateKeyPairSync } from "node:crypto";
import type { AdapterContext, NotificationMessage } from "@rakazo/adapter-kit";
import { describe, expect, it } from "vitest";
import type { ApnsTransport, ApnsVoipConfig } from "../calls/apns-voip.js";
import { credentialDigest } from "../secrets/credential-digest.js";
import { ApnsAlertProvider, isApnsDeviceToken } from "./apns-alert.js";
import type { PushRecord, PushTokenStore } from "./push-token-store.js";

const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const TEST_PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

const TEST_CONFIG: ApnsVoipConfig = {
  keyId: "KEY1234567",
  teamId: "TEAM123456",
  privateKey: TEST_PEM,
  environment: "production",
  bundleId: "com.example.rakazo",
};

const VALID_TOKEN = "a".repeat(64);
const SECOND_TOKEN = "b".repeat(64);
const EXPO_TOKEN = "ExponentPushToken[abc123]";

const CONTEXT: AdapterContext = {
  operationId: "op-1",
  traceId: "trace-1",
  spaceId: "space-1",
  userId: "user-1",
  signal: new AbortController().signal,
};

const MESSAGE: NotificationMessage = {
  kind: "completion",
  title: "Bot",
  body: "Done with your report",
  botId: "bot-1",
  threadId: "thread-1",
  runId: "run-1",
  badge: 2,
};

function memoryStore(initial: PushRecord[]): PushTokenStore & { removed: string[] } {
  let records = [...initial];
  const removed: string[] = [];
  return {
    removed,
    async list() {
      return records;
    },
    async save() {},
    async importLegacy() {
      return false;
    },
    async remove(_userId, tokenDigest) {
      if (tokenDigest) {
        removed.push(tokenDigest);
        records = records.filter((r) => credentialDigest(r.token) !== tokenDigest);
      }
    },
    async endSession() {},
  };
}

describe("isApnsDeviceToken", () => {
  it("accepts raw hex APNs tokens and rejects Expo tokens", () => {
    expect(isApnsDeviceToken(VALID_TOKEN)).toBe(true);
    expect(isApnsDeviceToken(EXPO_TOKEN)).toBe(false);
    expect(isApnsDeviceToken("short")).toBe(false);
  });
});

describe("ApnsAlertProvider", () => {
  it("delivers alerts only to native APNs tokens with alert headers and payload", async () => {
    const sent: Array<{ origin: string; headers: Record<string, string>; body: unknown }> = [];
    const transport: ApnsTransport = async (origin, headers, body) => {
      sent.push({ origin, headers, body: JSON.parse(body) });
      return { status: 200 };
    };
    const store = memoryStore([{ token: VALID_TOKEN }, { token: EXPO_TOKEN }]);
    const provider = new ApnsAlertProvider(store, TEST_CONFIG, { transport });

    expect(provider.describe()).toEqual({
      id: "apns-alert",
      contractVersion: "1.0",
      adapterVersion: "0.1.0",
      capabilities: { push: true, email: false },
    });

    await provider.send(MESSAGE, CONTEXT);

    expect(sent).toHaveLength(1);
    expect(sent[0]?.origin).toBe("https://api.push.apple.com");
    expect(sent[0]?.headers[":path"]).toBe(`/3/device/${VALID_TOKEN}`);
    expect(sent[0]?.headers["apns-topic"]).toBe("com.example.rakazo");
    expect(sent[0]?.headers["apns-push-type"]).toBe("alert");
    expect(sent[0]?.headers["apns-priority"]).toBe("10");
    expect(sent[0]?.body).toEqual({
      aps: {
        alert: { title: "Bot", body: "Done with your report" },
        "thread-id": "thread-1",
        sound: "default",
        badge: 2,
      },
      kind: "completion",
      botId: "bot-1",
      threadId: "thread-1",
      runId: "run-1",
    });
  });

  it("omits sound when notificationSounds returns false", async () => {
    let payload: Record<string, unknown> | undefined;
    const transport: ApnsTransport = async (_origin, _headers, body) => {
      payload = JSON.parse(body) as Record<string, unknown>;
      return { status: 200 };
    };
    const store = memoryStore([{ token: VALID_TOKEN }]);
    const provider = new ApnsAlertProvider(store, TEST_CONFIG, {
      transport,
      notificationSounds: async () => false,
    });

    await provider.send(MESSAGE, CONTEXT);
    expect((payload?.aps as Record<string, unknown>)?.sound).toBeUndefined();
  });

  it("removes tokens Apple rejects with 410 Unregistered and keeps healthy ones", async () => {
    const transport: ApnsTransport = async (_origin, headers) => {
      if (headers[":path"] === `/3/device/${VALID_TOKEN}`) {
        return { status: 410, reason: "Unregistered" };
      }
      return { status: 200 };
    };
    const store = memoryStore([{ token: VALID_TOKEN }, { token: SECOND_TOKEN }]);
    const provider = new ApnsAlertProvider(store, TEST_CONFIG, { transport });

    await provider.send(MESSAGE, CONTEXT);

    expect(store.removed).toEqual([credentialDigest(VALID_TOKEN)]);
    expect((await store.list(CONTEXT.userId)).map((r) => r.token)).toEqual([SECOND_TOKEN]);
  });
});
