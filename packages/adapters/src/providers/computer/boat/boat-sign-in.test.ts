import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ComputerGrant } from "../../../computers/sign-in/computer-sign-in.js";
import {
  computerSignInClient,
  computerSignInUrl,
  exchangeComputerSignInCode,
  readComputerSignInState,
  revokeComputerGrant,
} from "../../../computers/sign-in/computer-sign-in.js";
import { storedSignIn } from "../../../computers/sign-in/computer-sign-in.test-support.js";
import { computerSignInToken } from "../../../computers/sign-in/computer-sign-in-token.js";
import { createBoatClient } from "./boat-client.js";
import { boatOAuthEmulator } from "./boat-oauth.test-support.js";

const app = {
  clientId: "fake-boat-client",
  clientSecret: "fake-boat-client-secret",
  redirectUri: "https://autobots.example/computers/sign-in/callback",
};
const client = computerSignInClient("boat", {
  boatOAuthClientId: app.clientId,
  boatOAuthClientSecret: app.clientSecret,
})!;
const key = "fake-state-key";
const HOUR = 3_600_000;

let boat: ReturnType<typeof boatOAuthEmulator>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  boat = boatOAuthEmulator(app);
  vi.stubGlobal("fetch", boat.fetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** The user signs in to Boat from Settings and shares `sandboxes` with Autobots. */
async function signIn(sandboxes: string[]): Promise<ComputerGrant> {
  const back = boat.approve(
    computerSignInUrl(client, { userId: "user-1", redirectUri: app.redirectUri, key }),
    sandboxes,
  );
  const { verifier } = readComputerSignInState(back.searchParams.get("state")!, {
    userId: "user-1",
    key,
  });
  return exchangeComputerSignInCode(client, {
    code: back.searchParams.get("code")!,
    verifier,
    redirectUri: app.redirectUri,
    signal: AbortSignal.timeout(1_000),
  });
}

function signedInToken(stored: ReturnType<typeof storedSignIn>, grant: ComputerGrant) {
  return computerSignInToken(
    { prisma: stored.prisma, secrets: stored.secrets, client },
    { provider: "boat", values: {}, grant, secretId: "secret-1" },
  );
}

it("reaches the user's own sandboxes with the signed-in token, refreshing it as it lapses", async () => {
  const grant = await signIn(["sb-1"]);
  const stored = storedSignIn(grant);
  const boatClient = createBoatClient({ apiKey: signedInToken(stored, grant) });

  await expect(boatClient.get({ sandboxId: "sb-1" })).resolves.toMatchObject({
    sandbox: { id: "sb-1" },
  });
  vi.setSystemTime(Date.now() + HOUR);
  await expect(boatClient.get({ sandboxId: "sb-1" })).resolves.toMatchObject({
    sandbox: { id: "sb-1" },
  });
  await boatClient.deleteSandbox("sb-1");

  const tokens = new Set(boat.sandboxRequests.map((request) => request.token));
  expect(tokens).toEqual(new Set([grant.accessToken, stored.saved().accessToken]));
  expect(stored.saved().refreshToken).not.toBe(grant.refreshToken);
});

it("lets a process holding the old copy use the tokens another saved, so Boat never ends the sign-in", async () => {
  const grant = await signIn(["sb-1"]);
  const stored = storedSignIn(grant);
  const first = signedInToken(stored, grant);
  const second = signedInToken(stored, grant);

  vi.setSystemTime(Date.now() + HOUR);
  const refreshed = await first();
  // Past Boat's grace for a rotated refresh token: spending the old one now would end the sign-in.
  vi.setSystemTime(Date.now() + 2 * 60_000);
  expect(await second()).toBe(refreshed);
  vi.setSystemTime(Date.now() + HOUR);
  await expect(
    createBoatClient({ apiKey: second }).get({ sandboxId: "sb-1" }),
  ).resolves.toBeDefined();
});

it("ends the sign-in at Boat on disconnect, so its token can no longer be refreshed", async () => {
  const grant = await signIn(["sb-1"]);
  const stored = storedSignIn(grant);
  await revokeComputerGrant(client, grant, AbortSignal.timeout(1_000));

  vi.setSystemTime(Date.now() + HOUR);
  await expect(signedInToken(stored, grant)()).rejects.toMatchObject({
    code: "COMPUTER_SIGN_IN_ENDED",
  });
});
