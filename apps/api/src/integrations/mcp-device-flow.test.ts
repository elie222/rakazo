import { describe, expect, it, vi } from "vitest";
import type { DeviceFlowPreset } from "./mcp-device-flow.js";
import {
  beginMcpDeviceFlow,
  openDeviceFlowSession,
  pollMcpDeviceFlow,
  sealDeviceFlowSession,
} from "./mcp-device-flow.js";

const actor = { userId: "user-1", spaceId: "space-1" };
const key = "test-encryption-key-for-device-flow";

const githubPreset: DeviceFlowPreset = {
  id: "github",
  name: "GitHub",
  url: "https://api.githubcopilot.com/mcp/",
  deviceFlow: {
    authorizationEndpoint: "https://github.com/login/device/code",
    tokenEndpoint: "https://github.com/login/oauth/access_token",
    clientId: "Ov23liTestClient",
    scope: "repo read:org",
  },
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("mcp-device-flow", () => {
  it("binds sealed session tokens to the caller's user and space", () => {
    const token = sealDeviceFlowSession(
      { presetId: "github", deviceCode: "dc-1", expiresAt: 10_000 },
      actor,
      key,
    );
    expect(openDeviceFlowSession(token, actor, key)).toEqual({
      presetId: "github",
      deviceCode: "dc-1",
      expiresAt: 10_000,
    });
    expect(openDeviceFlowSession(token, { userId: "user-2", spaceId: "space-1" }, key)).toBeNull();
    expect(openDeviceFlowSession(token, { userId: "user-1", spaceId: "space-2" }, key)).toBeNull();
  });

  it("starts and polls an RFC 8628 device flow through pending, slow_down, and authorized", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          device_code: "dc-abc",
          user_code: "ABCD-1234",
          verification_uri: "https://github.com/login/device",
          expires_in: 900,
          interval: 5,
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ error: "authorization_pending" }))
      .mockResolvedValueOnce(jsonResponse({ error: "slow_down", interval: 10 }))
      .mockResolvedValueOnce(jsonResponse({ access_token: "gho_test_token" }));

    const started = await beginMcpDeviceFlow(githubPreset, actor, key, {
      fetch: fetchMock,
      now: () => 1_000,
    });
    expect(started.userCode).toBe("ABCD-1234");
    expect(started.verificationUri).toBe("https://github.com/login/device");
    expect(started.interval).toBe(5);

    expect(
      await pollMcpDeviceFlow(started.sessionToken, [githubPreset], actor, key, {
        fetch: fetchMock,
        now: () => 2_000,
      }),
    ).toEqual({ status: "pending" });

    expect(
      await pollMcpDeviceFlow(started.sessionToken, [githubPreset], actor, key, {
        fetch: fetchMock,
        now: () => 7_000,
      }),
    ).toEqual({ status: "slow_down", interval: 10 });

    expect(
      await pollMcpDeviceFlow(started.sessionToken, [githubPreset], actor, key, {
        fetch: fetchMock,
        now: () => 17_000,
      }),
    ).toEqual({
      status: "authorized",
      preset: githubPreset,
      accessToken: "gho_test_token",
    });
  });

  it("returns expired without calling the token endpoint once past expiresAt", async () => {
    const token = sealDeviceFlowSession(
      { presetId: "github", deviceCode: "dc-1", expiresAt: 5_000 },
      actor,
      key,
    );
    const fetchMock = vi.fn<typeof fetch>();
    expect(
      await pollMcpDeviceFlow(token, [githubPreset], actor, key, {
        fetch: fetchMock,
        now: () => 5_000,
      }),
    ).toEqual({ status: "expired" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("maps access_denied to denied", async () => {
    const token = sealDeviceFlowSession(
      { presetId: "github", deviceCode: "dc-1", expiresAt: 50_000 },
      actor,
      key,
    );
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: "access_denied" }));
    expect(
      await pollMcpDeviceFlow(token, [githubPreset], actor, key, {
        fetch: fetchMock,
        now: () => 2_000,
      }),
    ).toEqual({ status: "denied" });
  });

  it("cancels the response body before throwing on a non-OK begin response", async () => {
    const response = new Response("upstream error", { status: 503 });
    const cancelSpy = vi.spyOn(response.body as ReadableStream<Uint8Array>, "cancel");
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(response);

    await expect(
      beginMcpDeviceFlow(githubPreset, actor, key, { fetch: fetchMock }),
    ).rejects.toThrow("Could not start GitHub sign-in.");
    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });
});
