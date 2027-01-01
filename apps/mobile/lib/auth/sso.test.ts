import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { authHeaders, currentApiBase, fetchMobileJson } from "../api/api";
import { clearSpace } from "../api/api-server";
import {
  currentSessionGeneration,
  loadSessionToken,
  replaceSessionTokenIfCurrent,
  rotateSessionTokenIfCurrent,
} from "../api/session";
import { openInAppAuthSession } from "../platform/browser-auth";
import { reportMobileError } from "../platform/monitoring";
import { continueWithSso } from "./sso";

vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));

vi.mock("../platform/browser-auth", () => ({
  openInAppAuthSession: vi.fn(),
}));
vi.mock("../platform/monitoring", () => ({
  reportMobileError: vi.fn(),
}));
vi.mock("../api/api", () => ({
  authHeaders: vi.fn(async () => ({ authorization: "Bearer old-session" })),
  currentApiBase: vi.fn(() => "https://rakazo.example.test"),
  fetchMobileJson: vi.fn(),
}));
vi.mock("../api/api-server", () => ({
  clearSpace: vi.fn(async () => true),
}));
vi.mock("../api/session", () => ({
  currentSessionGeneration: vi.fn(() => 1),
  loadSessionToken: vi.fn(async () => "old-session"),
  replaceSessionTokenIfCurrent: vi.fn(async () => true),
  rotateSessionTokenIfCurrent: vi.fn(async () => true),
}));

const sessionCookie = encodeURIComponent("better-auth.session_token=new-session; Path=/; HttpOnly");
type Reply = { response: Response; body: unknown };
let startReply: Reply;
let socialReply: Reply;
let sessionUsers: string[];

/** The server's side: the start, sign-in, exchange and session endpoints the flow calls. */
async function fakeServer(input: unknown, init?: RequestInit): Promise<Reply> {
  const path = new URL(String(input)).pathname;
  if (path === "/api/auth/exact-sign-in/start") return startReply;
  if (path === "/api/auth/exact-sign-in/exchange") {
    const { code, verifier } = JSON.parse(String(init?.body)) as Record<string, string>;
    return code === "one-time-code" && verifier === "app-verifier"
      ? { response: Response.json({}), body: { token: "new-session" } }
      : { response: new Response(null, { status: 400 }), body: { code: "INVALID_SIGN_IN_CODE" } };
  }
  if (path === "/api/auth/get-session")
    return {
      response: Response.json({}),
      body: { user: { id: (sessionUsers.length > 1 ? sessionUsers.shift() : sessionUsers[0])! } },
    };
  return socialReply;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(replaceSessionTokenIfCurrent).mockReset().mockResolvedValue(true);
  vi.mocked(currentApiBase).mockReturnValue("https://rakazo.example.test");
  vi.mocked(currentSessionGeneration).mockReturnValue(1);
  vi.mocked(clearSpace).mockResolvedValue(true);
  startReply = {
    response: Response.json({}),
    body: { verifier: "app-verifier", challenge: "app-challenge" },
  };
  socialReply = {
    response: new Response(null, {
      headers: { "set-cookie": "better-auth.oauth_state=encrypted-state; Path=/; HttpOnly" },
    }),
    body: { url: "https://identity.example.test/authorize?state=test-state" },
  };
  sessionUsers = ["user-1"];
  vi.mocked(fetchMobileJson)
    .mockReset()
    .mockImplementation(fakeServer as typeof fetchMobileJson);
  vi.mocked(openInAppAuthSession).mockResolvedValue({
    type: "success",
    url: "rakazo://sign-in?code=one-time-code",
  });
});
afterEach(() => vi.restoreAllMocks());

const socialBody = () =>
  JSON.parse(
    String(
      vi
        .mocked(fetchMobileJson)
        .mock.calls.find(([url]) => String(url).includes("/sign-in/social"))?.[1]?.body,
    ),
  ) as Record<string, string>;

it("uses the Expo proxy, exchanges the returned code, and saves the existing session store", async () => {
  await expect(continueWithSso()).resolves.toBe(true);
  expect(vi.mocked(fetchMobileJson).mock.calls[1]?.[1]?.headers).toMatchObject({
    "x-rakazo-signup-surface": "ios",
  });
  expect(socialBody().callbackURL).toBe("rakazo://sign-in?challenge=app-challenge");
  const [url, callback] = vi.mocked(openInAppAuthSession).mock.calls[0]!;
  expect(callback).toBe("rakazo://sign-in");
  expect(new URL(url).pathname).toBe("/api/auth/expo-authorization-proxy");
  expect(new URL(url).searchParams.get("oauthState")).toBe("encrypted-state");
  expect(replaceSessionTokenIfCurrent).toHaveBeenCalledWith(1, "new-session");
  expect(clearSpace).toHaveBeenCalledOnce();
});
it("ignores a session cookie or someone else's code on the return, since any app can send it", async () => {
  for (const url of [
    `rakazo://sign-in?cookie=${sessionCookie}`,
    "rakazo://sign-in?code=someone-elses-code",
  ]) {
    vi.mocked(openInAppAuthSession).mockResolvedValue({ type: "success", url });
    await expect(continueWithSso()).rejects.toThrow();
  }
  expect(replaceSessionTokenIfCurrent).not.toHaveBeenCalled();
});
it("does not store a session on cancel", async () => {
  vi.mocked(openInAppAuthSession).mockResolvedValue({ type: "cancel" });
  await expect(continueWithSso()).resolves.toBe(false);
  expect(replaceSessionTokenIfCurrent).not.toHaveBeenCalled();
  expect(reportMobileError).not.toHaveBeenCalled();
});
it.each([
  "https://attacker.example.test/?code=one-time-code",
  "rakazo://sign-in?error=account_not_linked",
  "rakazo://sign-in",
])("rejects invalid callbacks", async (url) => {
  vi.mocked(openInAppAuthSession).mockResolvedValue({ type: "success", url });
  await expect(continueWithSso()).rejects.toThrow();
  expect(replaceSessionTokenIfCurrent).not.toHaveBeenCalled();
});
it("reports missing code and exchange failures to mobile monitoring without reporting expected refusals", async () => {
  vi.mocked(openInAppAuthSession).mockResolvedValueOnce({
    type: "success",
    url: "rakazo://sign-in",
  });
  await expect(continueWithSso("sign-in", "google")).rejects.toThrow(
    "Sign-in did not return a session",
  );
  expect(reportMobileError).toHaveBeenLastCalledWith(expect.any(Error), "mobile.auth", {
    stage: "callback",
    reason: "missing_code",
    action: "sign-in",
    provider: "google",
  });

  vi.mocked(openInAppAuthSession).mockResolvedValueOnce({
    type: "success",
    url: "rakazo://sign-in?code=bad-code",
  });
  await expect(continueWithSso("sign-in", "google")).rejects.toThrow();
  expect(reportMobileError).toHaveBeenLastCalledWith(expect.any(Error), "mobile.auth", {
    stage: "exchange",
    reason: "exchange_failed",
    status: "400",
    action: "sign-in",
    provider: "google",
  });

  vi.mocked(reportMobileError).mockClear();
  vi.mocked(openInAppAuthSession).mockResolvedValueOnce({
    type: "success",
    url: "rakazo://sign-in?error=ACCOUNT_DEACTIVATED",
  });
  await expect(continueWithSso("sign-in", "google")).rejects.toThrow("This account is deactivated");
  expect(reportMobileError).not.toHaveBeenCalled();
});
it("says when the server refused a deactivated account", async () => {
  vi.mocked(openInAppAuthSession).mockResolvedValue({
    type: "success",
    url: "rakazo://sign-in?error=ACCOUNT_DEACTIVATED",
  });
  await expect(continueWithSso()).rejects.toThrow("This account is deactivated");
  expect(replaceSessionTokenIfCurrent).not.toHaveBeenCalled();
});
it.each(["server", "session"])("drops results when the %s changes", async (changed) => {
  vi.mocked(openInAppAuthSession).mockImplementation(async () => {
    if (changed === "server")
      vi.mocked(currentApiBase).mockReturnValue("https://other.example.test");
    else vi.mocked(currentSessionGeneration).mockReturnValue(2);
    return { type: "success", url: "rakazo://sign-in?code=one-time-code" };
  });
  await expect(continueWithSso()).rejects.toThrow();
  expect(fetchMobileJson).toHaveBeenCalledTimes(2);
  expect(clearSpace).not.toHaveBeenCalled();
  expect(replaceSessionTokenIfCurrent).not.toHaveBeenCalled();
});
it("requires reauthentication to return the same account", async () => {
  sessionUsers = ["user-1", "other-user"];
  vi.mocked(openInAppAuthSession).mockResolvedValue({
    type: "success",
    url: "rakazo://account?code=one-time-code",
  });
  await expect(continueWithSso("reauthenticate")).rejects.toThrow();
  expect(authHeaders).toHaveBeenCalled();
  expect(replaceSessionTokenIfCurrent).not.toHaveBeenCalled();
});
it("keeps unsent messages when reauthentication returns the same account", async () => {
  vi.mocked(openInAppAuthSession).mockResolvedValue({
    type: "success",
    url: "rakazo://account?code=one-time-code",
  });
  await expect(continueWithSso("reauthenticate")).resolves.toBe(true);
  // Like a password change: the queue and its cache namespace move to the new token.
  expect(rotateSessionTokenIfCurrent).toHaveBeenCalledWith(1, "old-session", "new-session");
  expect(replaceSessionTokenIfCurrent).not.toHaveBeenCalled();
  expect(clearSpace).not.toHaveBeenCalled();
});
it("moves unsent messages from the token the reauthentication request carried", async () => {
  vi.mocked(openInAppAuthSession).mockResolvedValue({
    type: "success",
    url: "rakazo://account?code=one-time-code",
  });
  // A second read of the session store fails and reads as no session.
  vi.mocked(loadSessionToken).mockResolvedValueOnce("");
  await expect(continueWithSso("reauthenticate")).resolves.toBe(true);
  expect(rotateSessionTokenIfCurrent).toHaveBeenCalledWith(1, "old-session", "new-session");
});
it("starts authenticated linking without replacing the session", async () => {
  vi.mocked(openInAppAuthSession).mockResolvedValue({ type: "success", url: "rakazo://account" });
  await expect(continueWithSso("link")).resolves.toBe(true);
  const link = vi
    .mocked(fetchMobileJson)
    .mock.calls.find(([url]) => String(url).includes("/link-social"));
  expect(link?.[1]?.headers).toMatchObject({ authorization: "Bearer old-session" });
  expect(replaceSessionTokenIfCurrent).not.toHaveBeenCalled();
});

it("does not send a different server's token during authenticated linking", async () => {
  vi.mocked(authHeaders).mockImplementationOnce(async () => {
    vi.mocked(currentApiBase).mockReturnValue("https://other.example.test");
    return { authorization: "Bearer other-server-session" };
  });
  await expect(continueWithSso("link")).rejects.toThrow();
  expect(fetchMobileJson).not.toHaveBeenCalled();
  expect(openInAppAuthSession).not.toHaveBeenCalled();
});

it("explains technical session persistence failures", async () => {
  vi.mocked(replaceSessionTokenIfCurrent).mockRejectedValueOnce(new Error("SecureStoreException"));
  await expect(continueWithSso()).rejects.toThrow(
    "Could not save your sign-in on this device. Try again.",
  );
});
it("maps an unavailable server", async () => {
  socialReply = { response: new Response(null, { status: 503 }), body: {} };
  await expect(continueWithSso()).rejects.toThrow("Could not reach the server");
});
it("maps a malformed oauth_state cookie to a friendly error instead of URIError", async () => {
  socialReply = {
    response: new Response(null, {
      status: 200,
      headers: { "set-cookie": "better-auth.oauth_state=%ZZ; Path=/" },
    }),
    body: { url: "https://identity.example.test/authorize?state=test-state" },
  };
  await expect(continueWithSso()).rejects.toThrow("Could not continue");
  expect(openInAppAuthSession).not.toHaveBeenCalled();
});
