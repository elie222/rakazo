import { afterEach, expect, it, vi } from "vitest";
import { computerSignInClient } from "./computer-sign-in.js";
import { storedSignIn } from "./computer-sign-in.test-support.js";
import { computerSignInToken } from "./computer-sign-in-token.js";

const client = computerSignInClient("boat", {
  boatOAuthClientId: "fake-client",
  boatOAuthClientSecret: "fake-client-secret",
})!;

afterEach(() => {
  vi.unstubAllGlobals();
});

const expired = { accessToken: "old-access", refreshToken: "old-refresh", expiresAt: 0 };

it("refreshes an expiring token once for concurrent calls and saves the rotated tokens", async () => {
  const fetch = vi.fn(async () =>
    Response.json({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600 }),
  );
  vi.stubGlobal("fetch", fetch);
  const { prisma, secrets, saved } = storedSignIn(expired);
  const token = computerSignInToken(
    { prisma, secrets, client },
    { provider: "boat", values: {}, grant: expired, secretId: "secret-1" },
  );
  expect(await Promise.all([token(), token()])).toEqual(["new-access", "new-access"]);
  expect(fetch).toHaveBeenCalledOnce();
  expect(saved()).toMatchObject({ accessToken: "new-access", refreshToken: "new-refresh" });
  // Valid now, so no further refresh.
  await token();
  expect(fetch).toHaveBeenCalledOnce();
});

it("uses tokens another process refreshed while it waited, without spending the old ones", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const current = {
    accessToken: "their-access",
    refreshToken: "their-refresh",
    expiresAt: Date.now() + 3_600_000,
  };
  const { prisma, secrets } = storedSignIn(current);
  const token = computerSignInToken(
    { prisma, secrets, client },
    { provider: "boat", values: {}, grant: expired, secretId: "secret-1" },
  );
  expect(await token()).toBe("their-access");
  expect(fetch).not.toHaveBeenCalled();
});

it("keeps a sign-in the provider ended as ended, so Settings asks to sign in again", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ error: "invalid_grant" }, { status: 400 }));
  const { prisma, secrets, saved } = storedSignIn(expired);
  const token = computerSignInToken(
    { prisma, secrets, client },
    { provider: "boat", values: {}, grant: expired, secretId: "secret-1" },
  );
  await expect(token()).rejects.toMatchObject({ code: "COMPUTER_SIGN_IN_ENDED" });
  expect(saved()).toEqual({ accessToken: "", expiresAt: 0 });
});
