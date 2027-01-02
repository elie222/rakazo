import { MCP_OAUTH_RESOURCE_REFUSED, MOBILE_MCP_OAUTH_CALLBACK_URL } from "@rakazo/contracts";
import { errorCode } from "@rakazo/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SystemAuthBrowser } from "../platform/browser-auth";
import type { SaveSend } from "../query/query";
import { signInToMcpServer } from "./mcp-oauth";

const SESSION = "mobile-session-1";
const send = vi.fn();
const openURL = vi.fn();
const openFallbackAuthSession = vi.fn();
const urlListeners = new Set<(url: string) => void>();
const appStateListeners = new Set<(state: string) => void>();

const browser: SystemAuthBrowser = {
  openURL,
  onUrl: (listener) => {
    urlListeners.add(listener);
    return () => urlListeners.delete(listener);
  },
  onAppState: (listener) => {
    appStateListeners.add(listener);
    return () => appStateListeners.delete(listener);
  },
  openFallbackAuthSession,
};

beforeEach(() => {
  vi.useRealTimers();
  urlListeners.clear();
  appStateListeners.clear();
  openURL.mockReset().mockResolvedValue(undefined);
  openFallbackAuthSession.mockReset();
  send.mockReset().mockImplementation(async (path: string) =>
    path === "mcp/oauth/begin"
      ? {
          status: "authorization_required",
          sessionId: SESSION,
          authorizationUrl: "https://auth.example.test/authorize",
        }
      : { ok: true },
  );
});

afterEach(() => {
  vi.useRealTimers();
});

function emitUrl(url: string) {
  for (const listener of [...urlListeners]) listener(url);
}

function emitAppState(state: string) {
  for (const listener of [...appStateListeners]) listener(state);
}

function returnWith(params: Record<string, string>) {
  openURL.mockImplementationOnce(async () => {
    emitUrl(`${MOBILE_MCP_OAUTH_CALLBACK_URL}?${new URLSearchParams(params)}`);
  });
}

const signIn = () =>
  signInToMcpServer(
    send as unknown as SaveSend,
    "server-1",
    undefined,
    undefined,
    undefined,
    undefined,
    browser,
  );

it("opens the system browser and finishes once the callback deep link arrives", async () => {
  openURL.mockImplementationOnce(async () => {
    // Unrelated deep links should be ignored while waiting for the OAuth callback.
    emitUrl("rakazo://thread/123");
    emitUrl(`${MOBILE_MCP_OAUTH_CALLBACK_URL}?code=code-1&state=${SESSION}`);
  });

  await expect(signIn()).resolves.toBe("connected");

  expect(send).toHaveBeenCalledWith("mcp/oauth/begin", { serverId: "server-1", client: "mobile" });
  expect(openURL).toHaveBeenCalledWith("https://auth.example.test/authorize");
  expect(openFallbackAuthSession).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledWith("mcp/oauth/complete", {
    sessionId: SESSION,
    state: SESSION,
    code: "code-1",
  });
  expect(urlListeners.size).toBe(0);
  expect(appStateListeners.size).toBe(0);
});

it("ignores the browser callback after the account card closes", async () => {
  const controller = new AbortController();
  openURL.mockImplementationOnce(async () => {
    controller.abort();
    emitUrl(`${MOBILE_MCP_OAUTH_CALLBACK_URL}?code=late&state=${SESSION}`);
  });
  await expect(
    signInToMcpServer(
      send as unknown as SaveSend,
      "server-1",
      "https://example.test/mcp",
      controller.signal,
      undefined,
      undefined,
      browser,
    ),
  ).resolves.toBe("cancelled");
  expect(send).not.toHaveBeenCalledWith("mcp/oauth/complete", expect.anything());
  expect(urlListeners.size).toBe(0);
});

it("reads a refusal at the provider as cancelled and reports its other errors", async () => {
  returnWith({ error: "access_denied", state: SESSION });
  await expect(signIn()).resolves.toBe("cancelled");

  returnWith({ error: "server_error", error_description: "Provider is down", state: SESSION });
  await expect(signIn()).rejects.toThrow("Provider is down");
  expect(send).not.toHaveBeenCalledWith("mcp/oauth/complete", expect.anything());
});

it.each([
  ["?resource=https%3A%2F%2Fmcp.example.test", MCP_OAUTH_RESOURCE_REFUSED],
  ["", undefined],
])("blames the resource only when the sign-in link named one: %j", async (query, code) => {
  send.mockResolvedValueOnce({
    status: "authorization_required",
    sessionId: SESSION,
    authorizationUrl: `https://auth.example.test/authorize${query}`,
  });
  returnWith({ error: "invalid_target", error_description: "Wrong target", state: SESSION });
  const failure = await signIn().catch((error: unknown) => error);
  expect(errorCode(failure)).toBe(code);
});

it("refuses a code returned for another sign-in", async () => {
  returnWith({ code: "code-1", state: "mobile-session-0" });

  await expect(signIn()).rejects.toThrow();
  expect(send).not.toHaveBeenCalledWith("mcp/oauth/complete", expect.anything());
});

it("treats returning to the app without a callback as cancelled", async () => {
  vi.useFakeTimers();
  const pending = signIn();
  await vi.waitFor(() => expect(openURL).toHaveBeenCalledTimes(1));

  emitAppState("background");
  emitAppState("active");
  await vi.advanceTimersByTimeAsync(1_500);

  await expect(pending).resolves.toBe("cancelled");
  expect(urlListeners.size).toBe(0);
  expect(appStateListeners.size).toBe(0);
});

it("falls back to the in-app auth session when the system refuses to open the browser", async () => {
  openURL.mockRejectedValueOnce(new Error("No default browser"));
  openFallbackAuthSession.mockResolvedValueOnce({
    type: "success",
    url: `${MOBILE_MCP_OAUTH_CALLBACK_URL}?code=fallback-code&state=${SESSION}`,
  });

  await expect(signIn()).resolves.toBe("connected");
  expect(openFallbackAuthSession).toHaveBeenCalledWith(
    "https://auth.example.test/authorize",
    MOBILE_MCP_OAUTH_CALLBACK_URL,
  );
  expect(send).toHaveBeenCalledWith("mcp/oauth/complete", {
    sessionId: SESSION,
    state: SESSION,
    code: "fallback-code",
  });
});

it("skips the browser when the server is already signed in", async () => {
  send.mockResolvedValueOnce({ status: "already_connected" });

  await expect(signIn()).resolves.toBe("already_connected");
  expect(openURL).not.toHaveBeenCalled();
  expect(openFallbackAuthSession).not.toHaveBeenCalled();
});
