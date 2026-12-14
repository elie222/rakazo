import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computerSignInClient,
  computerSignInUrl,
  exchangeComputerSignInCode,
  readComputerSignInState,
  refreshComputerGrant,
} from "./computer-sign-in.js";

const client = computerSignInClient("boat", {
  boatOAuthClientId: "fake-client",
  boatOAuthClientSecret: "fake-client-secret",
})!;
const key = "fake-state-key";

afterEach(() => {
  vi.unstubAllGlobals();
});

function startSignIn() {
  return computerSignInUrl(client, {
    userId: "user-1",
    redirectUri: "https://autobots.example/computers/sign-in/callback",
    key,
    now: 1_000,
  });
}

function startedState() {
  return new URL(startSignIn()).searchParams.get("state")!;
}

function tokenEndpoint(status: number, body: unknown) {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json(body, { status }));
  vi.stubGlobal("fetch", fetch);
  return () => new URLSearchParams(String(fetch.mock.calls[0]?.[1].body));
}

describe("computer sign-in", () => {
  it("is offered only once the deployment registers its app with the provider", () => {
    expect(computerSignInClient("boat", {})).toBeUndefined();
    expect(computerSignInClient("boat", { boatOAuthClientId: "fake-client" })).toBeUndefined();
    expect(computerSignInClient("e2b", { boatOAuthClientId: "fake-client" })).toBeUndefined();
  });

  it("asks for the provider's scopes with an S256 challenge of the verifier the state yields", () => {
    const url = new URL(startSignIn());
    const { provider, verifier } = readComputerSignInState(url.searchParams.get("state")!, {
      userId: "user-1",
      key,
      now: 2_000,
    });
    expect(provider).toBe("boat");
    expect(url.searchParams.get("code_challenge")).toBe(
      createHash("sha256").update(verifier).digest("base64url"),
    );
    expect(url.searchParams.get("scope")).toContain("sandbox.delete-own");
  });

  it("refuses to let another user finish a sign-in", () => {
    expect(() =>
      readComputerSignInState(startedState(), { userId: "user-2", key, now: 2_000 }),
    ).toThrow("expired");
  });

  it("refuses a sign-in finished after it expired", () => {
    expect(() =>
      readComputerSignInState(startedState(), { userId: "user-1", key, now: 1_000 + 11 * 60_000 }),
    ).toThrow("expired");
  });

  it("refuses a state that was changed", () => {
    expect(() =>
      readComputerSignInState(`${startedState()}x`, { userId: "user-1", key, now: 2_000 }),
    ).toThrow("expired");
  });

  it("redeems the code with its verifier and the app's credentials", async () => {
    const sent = tokenEndpoint(200, {
      access_token: "fake-access",
      refresh_token: "fake-refresh",
      expires_in: 3600,
    });
    const grant = await exchangeComputerSignInCode(client, {
      code: "fake-code",
      verifier: "fake-verifier",
      redirectUri: "https://autobots.example/computers/sign-in/callback",
      signal: AbortSignal.timeout(1_000),
    });
    expect(grant).toMatchObject({ accessToken: "fake-access", refreshToken: "fake-refresh" });
    expect(grant.expiresAt).toBeGreaterThan(Date.now());
    expect(Object.fromEntries(sent())).toMatchObject({
      grant_type: "authorization_code",
      code_verifier: "fake-verifier",
      client_id: "fake-client",
      client_secret: "fake-client-secret",
    });
  });

  it("refuses a code the provider no longer accepts as the user's to retry", async () => {
    tokenEndpoint(400, { error: "invalid_grant" });
    await expect(
      exchangeComputerSignInCode(client, {
        code: "fake-code",
        verifier: "fake-verifier",
        redirectUri: "https://autobots.example/computers/sign-in/callback",
        signal: AbortSignal.timeout(1_000),
      }),
    ).rejects.toMatchObject({ kind: "BAD_REQUEST" });
  });

  it("keeps the refresh token when the provider does not rotate it", async () => {
    tokenEndpoint(200, { access_token: "fake-access-2" });
    expect(await refreshComputerGrant(client, "fake-refresh", AbortSignal.timeout(1_000))).toEqual({
      accessToken: "fake-access-2",
      refreshToken: "fake-refresh",
    });
  });

  it("reports a sign-in the provider ended", async () => {
    tokenEndpoint(400, { error: "invalid_grant" });
    expect(await refreshComputerGrant(client, "fake-refresh", AbortSignal.timeout(1_000))).toBe(
      "invalid_grant",
    );
  });
});
