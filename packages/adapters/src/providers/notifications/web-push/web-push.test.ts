import {
  createDecipheriv,
  createECDH,
  createPublicKey,
  hkdfSync,
  randomBytes,
  verify,
} from "node:crypto";
import { createLogger, createTestSink, installLogger } from "@rakazo/logging";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPublicOnlyFetch } from "../../../web/web-ssrf.js";
import { WebPushProvider } from "./web-push.js";
import { createWebPushProvider } from "./web-push-config.js";

const config = { encryptionKey: "fake-encryption-key", webOrigin: "https://app.example.com" };
const message = {
  kind: "help" as const,
  title: "Scout needs an answer",
  body: "Which flight?",
  botId: "bot-1",
  threadId: "thread-1",
  sender: { botId: "bot-1", name: "Scout", avatar: "picture" },
};
const browser = createECDH("prime256v1");
const auth = randomBytes(16);
const subscription = {
  endpoint: "https://push.example.net/send/fake-device-address",
  p256dh: browser.generateKeys("base64url"),
  auth: auth.toString("base64url"),
};
const hkdf = (key: Buffer, salt: Buffer, info: string | Buffer, length: number) =>
  Buffer.from(hkdfSync("sha256", key, salt, info, length));

/** The browser's side of RFC 8291, checked against the RFC's own example below. */
function decrypt(body: Buffer, receiver: ReturnType<typeof createECDH>, authSecret: Buffer) {
  const salt = body.subarray(0, 16);
  expect(body.readUInt32BE(16)).toBe(4096);
  const senderKey = body.subarray(21, 21 + body[20]!);
  const info = Buffer.concat([Buffer.from("WebPush: info\0"), receiver.getPublicKey(), senderKey]);
  const secret = hkdf(receiver.computeSecret(senderKey), authSecret, info, 32);
  const decipher = createDecipheriv(
    "aes-128-gcm",
    hkdf(secret, salt, "Content-Encoding: aes128gcm\0", 16),
    hkdf(secret, salt, "Content-Encoding: nonce\0", 12),
  );
  decipher.setAuthTag(body.subarray(-16));
  const record = body.subarray(21 + senderKey.length, -16);
  const plain = Buffer.concat([decipher.update(record), decipher.final()]);
  expect(plain.at(-1)).toBe(2);
  return plain.subarray(0, -1).toString();
}

/** Answers each request with the next status, repeating the last. */
function pushService(...replies: Array<{ status: number; headers?: Record<string, string> }>) {
  const requests: Array<{ url: string; headers: Headers; body: Buffer }> = [];
  const fetch = (async (input: string | URL, init?: RequestInit) => {
    requests.push({
      url: String(input),
      headers: new Headers(init?.headers),
      body: Buffer.from(init?.body as Uint8Array<ArrayBuffer>),
    });
    const reply = replies[Math.min(requests.length, replies.length) - 1]!;
    return new Response(null, reply);
  }) as typeof globalThis.fetch;
  return { requests, fetch };
}

let sink: ReturnType<typeof createTestSink>;
beforeEach(() => {
  sink = createTestSink();
  installLogger(createLogger({ service: "rakazo-worker", sinks: [sink] }));
});
afterEach(() => {
  vi.useRealTimers();
});

it("reads the RFC 8291 example, so the checks below prove the encryption", () => {
  const receiver = createECDH("prime256v1");
  receiver.setPrivateKey("q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94", "base64url");
  const body = Buffer.from(
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml" +
      "mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT" +
      "pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
    "base64url",
  );
  expect(decrypt(body, receiver, Buffer.from("BTBZMqHH6r4Tts7J_aSIgg", "base64url"))).toBe(
    "When I grow up, I want to be a watermelon",
  );
});

it("sends an alert only the subscribed browser can read, signed for its push service", async () => {
  const { requests, fetch } = pushService({ status: 201 });
  const push = new WebPushProvider(config, fetch);
  expect(await push.send(subscription, { ...message, groupId: "group-1" }, "space-1")).toBe("sent");
  const [{ url, headers, body }] = requests as [(typeof requests)[number]];
  expect(url).toBe(subscription.endpoint);
  expect(Object.fromEntries(headers)).toMatchObject({
    "content-encoding": "aes128gcm",
    ttl: "86400",
    urgency: "high",
    topic: expect.stringMatching(/^[\w-]{32}$/),
  });
  const payload = JSON.parse(decrypt(body, browser, auth));
  expect(payload).toMatchObject({
    title: "Scout needs an answer",
    body: "Which flight?",
    kind: "help",
    botId: "bot-1",
    groupId: "group-1",
    spaceId: "space-1",
  });
  expect(payload).not.toHaveProperty("sender");

  const [, token, key] = /^vapid t=(\S+), k=(\S+)$/.exec(headers.get("authorization")!)!;
  expect(key).toBe(push.publicKey);
  const point = Buffer.from(key!, "base64url");
  const publicKey = createPublicKey({
    format: "jwk",
    key: {
      kty: "EC",
      crv: "P-256",
      x: point.subarray(1, 33).toString("base64url"),
      y: point.subarray(33).toString("base64url"),
    },
  });
  const [header, claims, signature] = token!.split(".") as [string, string, string];
  expect(
    verify(
      "sha256",
      Buffer.from(`${header}.${claims}`),
      { key: publicKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(signature, "base64url"),
    ),
  ).toBe(true);
  const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString());
  expect(decode(header)).toEqual({ typ: "JWT", alg: "ES256" });
  const { aud, sub, exp } = decode(claims);
  expect({ aud, sub }).toEqual({ aud: "https://push.example.net", sub: config.webOrigin });
  expect(exp).toBeGreaterThan(Date.now() / 1000);
  expect(exp).toBeLessThanOrEqual(Date.now() / 1000 + 24 * 60 * 60);
});

it("keeps one key per deployment", () => {
  const { publicKey } = new WebPushProvider(config);
  expect(new WebPushProvider(config).publicKey).toBe(publicKey);
  expect(new WebPushProvider({ ...config, encryptionKey: "another" }).publicKey).not.toBe(
    publicKey,
  );
});

it("cuts long text to fit the 4096 bytes a push service accepts", async () => {
  const { requests, fetch } = pushService({ status: 201 });
  const id = "x".repeat(200);
  await new WebPushProvider(config, fetch).send(
    subscription,
    // JSON writes a control character as six bytes, the most any character takes.
    { ...message, title: "\u0001".repeat(5000), body: "\u0001".repeat(5000), messageId: id },
    id,
  );
  expect(requests[0]!.body.length).toBeLessThanOrEqual(4096);
  expect(JSON.parse(decrypt(requests[0]!.body, browser, auth)).body).toMatch(/…$/);
});

it.each([404, 410])("reports a dropped subscription on %i without retrying", async (status) => {
  const { requests, fetch } = pushService({ status });
  expect(await new WebPushProvider(config, fetch).send(subscription, message, "space-1")).toBe(
    "invalid",
  );
  expect(requests).toHaveLength(1);
});

it.each([429, 503])("waits as long as a %i asks, then sends again", async (status) => {
  vi.useFakeTimers();
  const { requests, fetch } = pushService(
    { status, headers: { "retry-after": "7" } },
    { status: 201 },
  );
  const sent = new WebPushProvider(config, fetch).send(subscription, message, "space-1");
  await vi.advanceTimersByTimeAsync(6_900);
  expect(requests).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(200);
  expect(await sent).toBe("sent");
  expect(requests).toHaveLength(2);
});

it("fails without throwing, and keeps the address, keys and text out of the log", async () => {
  const { requests, fetch } = pushService({ status: 403 });
  expect(await new WebPushProvider(config, fetch).send(subscription, message, "space-1")).toBe(
    "failed",
  );
  expect(requests).toHaveLength(1);
  const logged = JSON.stringify(sink.events);
  expect(logged).toContain("web.push_failed");
  for (const secret of ["fake-device-address", subscription.p256dh, subscription.auth, "flight"])
    expect(logged).not.toContain(secret);
});

it.each([
  "http://push.example.net/fake-device-address",
  "not a url fake-device-address",
  "https://127.0.0.1/fake-device-address",
  "https://localhost/fake-device-address",
  "https://internal.example.net/fake-device-address",
])("refuses to post to %s", async (endpoint) => {
  // The real guard, with a resolver that finds a private address for a public-looking name.
  const resolve = vi.fn(async () => [{ address: "10.0.0.5", family: 4 }]);
  const push = new WebPushProvider(config, createPublicOnlyFetch(resolve));
  expect(await push.send({ ...subscription, endpoint }, message, "space-1")).toBe("failed");
  expect(resolve.mock.calls.length).toBeLessThanOrEqual(1);
  expect(JSON.stringify(sink.events)).not.toContain("fake-device-address");
});

it("builds no sender until a deployment with an https address turns it on", async () => {
  expect(await createWebPushProvider(undefined)).toBeUndefined();
  expect(
    await createWebPushProvider({ ...config, webOrigin: "http://127.0.0.1:5173" }),
  ).toBeUndefined();
  expect(await createWebPushProvider(config)).toBeInstanceOf(WebPushProvider);
});
