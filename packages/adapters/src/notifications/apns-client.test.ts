import { generateKeyPairSync, verify } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { ApnsTransport } from "./apns-client.js";
import { ApnsClient } from "./apns-client.js";
import { apnsConfig } from "./apns-config.js";

const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const config = {
  keyId: "test-key",
  teamId: "test-team",
  privateKey: keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  environment: "sandbox" as const,
  bundleId: "test.app",
};
const request = {
  topic: "test.app",
  pushType: "alert",
  priority: 10 as const,
  expiration: Math.floor(Date.now() / 1000) + 45,
  body: { aps: {} },
};

describe("APNs client", () => {
  it("constructs an expiring HTTP/2 request and a valid ES256 token", async () => {
    const transport = vi.fn<ApnsTransport>().mockResolvedValue({ status: 200 });
    const client = new ApnsClient(config, transport);
    expect(await client.send("fake-device-token", request, "test.failed")).toBe("sent");
    const [origin, headers, body] = transport.mock.calls[0]!;
    expect(origin).toBe("https://api.sandbox.push.apple.com");
    expect(headers).toMatchObject({
      ":method": "POST",
      ":path": "/3/device/fake-device-token",
      "apns-topic": "test.app",
      "apns-push-type": "alert",
      "apns-priority": "10",
      "apns-expiration": String(request.expiration),
    });
    expect(JSON.parse(body)).toEqual(request.body);
    expect(body).not.toContain("PRIVATE KEY");
    await client.send("another-fake-token", request, "test.failed");
    expect(transport.mock.calls[1]![1].authorization).toBe(headers.authorization);
    const jwt = headers.authorization!.slice("bearer ".length).split(".");
    expect(
      verify(
        "sha256",
        Buffer.from(`${jwt[0]}.${jwt[1]}`),
        { key: keys.publicKey, dsaEncoding: "ieee-p1363" },
        Buffer.from(jwt[2]!, "base64url"),
      ),
    ).toBe(true);
  });
  it.each([
    [{ status: 410 }, "invalid"],
    [{ status: 400, reason: "Unregistered" }, "invalid"],
    // Also returned for a sandbox/production mismatch, which must not drop every token.
    [{ status: 400, reason: "BadDeviceToken" }, "unavailable"],
  ] as const)("classifies %j as %s", async (reply, result) => {
    expect(
      await new ApnsClient(config, async () => reply).send("fake", request, "test.failed"),
    ).toBe(result);
  });
  it("drops a token rejected with BadDeviceToken once another push got through", async () => {
    const transport = vi.fn<ApnsTransport>().mockResolvedValue({
      status: 400,
      reason: "BadDeviceToken",
    });
    const push = new ApnsClient(config, transport);
    expect(await push.send("fake", request, "test.failed")).toBe("unavailable");
    transport.mockResolvedValueOnce({ status: 200 });
    expect(await push.send("working-token", request, "test.failed")).toBe("sent");
    expect(await push.send("fake", request, "test.failed")).toBe("invalid");
    expect(await push.send("fake", request, "test.failed")).toBe("invalid");
  });
  it("stops trusting an old delivery to drop rejected tokens", async () => {
    vi.useFakeTimers();
    try {
      const transport = vi.fn<ApnsTransport>().mockResolvedValueOnce({ status: 200 });
      const push = new ApnsClient(config, transport);
      expect(await push.send("working-token", request, "test.failed")).toBe("sent");
      vi.advanceTimersByTime(24 * 3600_000);
      transport.mockResolvedValue({ status: 400, reason: "BadDeviceToken" });
      expect(await push.send("fake", request, "test.failed")).toBe("unavailable");
    } finally {
      vi.useRealTimers();
    }
  });
  it("does not throw on a transient error", async () => {
    const transport = vi.fn<ApnsTransport>().mockRejectedValue(new Error("offline"));
    expect(await new ApnsClient(config, transport).send("fake", request, "test.failed")).toBe(
      "unavailable",
    );
  });
  it("is optional and validates incomplete configuration without exposing values", () => {
    expect(apnsConfig({})).toBeUndefined();
    expect(() => apnsConfig({ APNS_VOIP_KEY_ID: "private-value" })).toThrow(
      "must be configured together",
    );
    expect(
      apnsConfig({
        APNS_VOIP_KEY_ID: "test-key",
        APNS_VOIP_TEAM_ID: "test-team",
        APNS_VOIP_PRIVATE_KEY: "test-key-contents",
      }),
    ).toMatchObject({ environment: "production", bundleId: "io.github.sahilsaini432.autobots" });
  });
});
