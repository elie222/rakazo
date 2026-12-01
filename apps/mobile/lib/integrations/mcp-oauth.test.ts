import { MOBILE_MCP_OAUTH_CALLBACK_URL } from "@rakazo/contracts";
import { openAuthSessionAsync } from "expo-web-browser";
import { beforeEach, expect, it, vi } from "vitest";
import type { SaveSend } from "../query/query";
import { signInToMcpServer } from "./mcp-oauth";

vi.mock("expo-web-browser", () => ({ openAuthSessionAsync: vi.fn() }));
vi.mock("@lingui/core/macro", () => ({
  t: (parts: TemplateStringsArray) => parts.join(""),
}));

const SESSION = "mobile-session-1";
const ISSUER = "https://auth.example.test";
const send = vi.fn();

beforeEach(() => {
  vi.mocked(openAuthSessionAsync).mockReset();
  send.mockReset().mockImplementation(async (path: string) =>
    path === "mcp/oauth/begin"
      ? {
          status: "authorization_required",
          sessionId: SESSION,
          authorizationUrl: "https://auth.example.test/authorize",
          expectedIssuer: ISSUER,
          issRequired: false,
        }
      : { ok: true },
  );
});

function returnWith(params: Record<string, string> | string) {
  const query = typeof params === "string" ? params : new URLSearchParams(params).toString();
  vi.mocked(openAuthSessionAsync).mockResolvedValue({
    type: "success",
    url: `${MOBILE_MCP_OAUTH_CALLBACK_URL}?${query}`,
  });
}

const signIn = () => signInToMcpServer(send as unknown as SaveSend, "server-1");

it("finishes the sign-in in the app once the browser hands the code back", async () => {
  returnWith({ code: "code-1", state: SESSION });

  await expect(signIn()).resolves.toBe("connected");

  expect(send).toHaveBeenCalledWith("mcp/oauth/begin", {
    serverId: "server-1",
    client: "mobile",
    supportsIssuerCallback: true,
  });
  expect(openAuthSessionAsync).toHaveBeenCalledWith(
    "https://auth.example.test/authorize",
    MOBILE_MCP_OAUTH_CALLBACK_URL,
  );
  expect(send).toHaveBeenCalledWith("mcp/oauth/complete", {
    sessionId: SESSION,
    state: SESSION,
    code: "code-1",
  });
});

it("reads a refusal at the provider as cancelled and reports its other errors", async () => {
  returnWith({ error: "access_denied", state: SESSION });
  await expect(signIn()).resolves.toBe("cancelled");

  returnWith({ error: "server_error", error_description: "Provider is down", state: SESSION });
  await expect(signIn()).rejects.toThrow("Provider is down");
  expect(send).not.toHaveBeenCalledWith("mcp/oauth/complete", expect.anything());
});

it("refuses a code returned for another sign-in", async () => {
  returnWith({ code: "code-1", state: "mobile-session-0" });

  await expect(signIn()).rejects.toThrow();
  expect(send).not.toHaveBeenCalledWith("mcp/oauth/complete", expect.anything());
});

it("treats closing the browser as cancelled", async () => {
  vi.mocked(openAuthSessionAsync).mockResolvedValueOnce({ type: "cancel" } as never);

  await expect(signIn()).resolves.toBe("cancelled");
  expect(send).not.toHaveBeenCalledWith("mcp/oauth/complete", expect.anything());
});

it("skips the browser when the server is already signed in", async () => {
  send.mockResolvedValueOnce({ status: "already_connected" });

  await expect(signIn()).resolves.toBe("already_connected");
  expect(openAuthSessionAsync).not.toHaveBeenCalled();
});

it("forwards verified iss and rejects missing, mismatched, or duplicate iss", async () => {
  send.mockImplementation(async (path: string) =>
    path === "mcp/oauth/begin"
      ? {
          status: "authorization_required",
          sessionId: SESSION,
          authorizationUrl: "https://auth.example.test/authorize",
          expectedIssuer: ISSUER,
          issRequired: true,
        }
      : { ok: true },
  );

  returnWith({ code: "code-1", state: SESSION, iss: ISSUER });
  await expect(signIn()).resolves.toBe("connected");
  expect(send).toHaveBeenCalledWith("mcp/oauth/complete", {
    sessionId: SESSION,
    state: SESSION,
    code: "code-1",
    iss: ISSUER,
  });

  send.mockClear();
  for (const query of [
    `code=code-1&state=${SESSION}`,
    `code=code-1&state=${SESSION}&iss=https%3A%2F%2Fevil.example.test`,
    `code=code-1&state=${SESSION}&iss=${encodeURIComponent(`${ISSUER}/`)}`,
    `code=code-1&state=${SESSION}&iss=${encodeURIComponent(ISSUER)}&iss=https%3A%2F%2Fevil.example.test`,
  ]) {
    returnWith(query);
    await expect(signIn()).rejects.toThrow("Could not sign in");
  }
  expect(send).not.toHaveBeenCalledWith("mcp/oauth/complete", expect.anything());
});

it("refuses unverified error callbacks before showing error_description or returning cancelled", async () => {
  send.mockImplementation(async (path: string) =>
    path === "mcp/oauth/begin"
      ? {
          status: "authorization_required",
          sessionId: SESSION,
          authorizationUrl: "https://auth.example.test/authorize",
          expectedIssuer: ISSUER,
          issRequired: true,
        }
      : { ok: true },
  );

  for (const query of [
    `error=access_denied&state=wrong-state&iss=${encodeURIComponent(ISSUER)}`,
    `error=access_denied&state=%20${SESSION}%20&iss=${encodeURIComponent(ISSUER)}`,
    `error=server_error&error_description=Spoofed+error&state=wrong-state&iss=${encodeURIComponent(ISSUER)}`,
    `error=access_denied&state=${SESSION}`,
    `error=server_error&error_description=Spoofed+error&state=${SESSION}&iss=https%3A%2F%2Fevil.example.test`,
    `error=server_error&error_description=Spoofed+error&state=${SESSION}&iss=${encodeURIComponent(ISSUER)}&iss=https%3A%2F%2Fevil.example.test`,
    `error=access_denied&error=server_error&state=${SESSION}&iss=${encodeURIComponent(ISSUER)}`,
    `error=server_error&error_description=A&error_description=B&state=${SESSION}&iss=${encodeURIComponent(ISSUER)}`,
    `code=code-1&error=access_denied&state=${SESSION}&iss=${encodeURIComponent(ISSUER)}`,
    `code=code-1&error=&state=${SESSION}&iss=${encodeURIComponent(ISSUER)}`,
    `code=code-1&error=%20&state=${SESSION}&iss=${encodeURIComponent(ISSUER)}`,
    `code=%20&error=access_denied&state=${SESSION}&iss=${encodeURIComponent(ISSUER)}`,
    `code=code-1&error_description=Spoofed&state=${SESSION}&iss=${encodeURIComponent(ISSUER)}`,
    `error=%20&error_description=Spoofed+error&state=${SESSION}&iss=${encodeURIComponent(ISSUER)}`,
  ]) {
    returnWith(query);
    await expect(signIn(), query).rejects.toThrow("Could not sign in");
  }

  // Verified error callback with matching state and iss still works normally.
  returnWith({ error: "access_denied", state: SESSION, iss: ISSUER });
  await expect(signIn()).resolves.toBe("cancelled");
  returnWith({
    error: "server_error",
    error_description: "Provider is down",
    state: SESSION,
    iss: ISSUER,
  });
  await expect(signIn()).rejects.toThrow("Provider is down");
});

it("completes when an earlier API omits expectedIssuer and issRequired while still validating state and params", async () => {
  send.mockImplementation(async (path: string) =>
    path === "mcp/oauth/begin"
      ? {
          status: "authorization_required",
          sessionId: SESSION,
          authorizationUrl: "https://auth.example.test/authorize",
        }
      : { ok: true },
  );

  returnWith({ code: "code-1", state: SESSION });
  await expect(signIn()).resolves.toBe("connected");
  expect(send).toHaveBeenCalledWith("mcp/oauth/complete", {
    sessionId: SESSION,
    state: SESSION,
    code: "code-1",
  });

  send.mockClear();
  returnWith({ code: "code-2", state: SESSION, iss: ISSUER });
  await expect(signIn()).resolves.toBe("connected");
  expect(send).toHaveBeenCalledWith("mcp/oauth/complete", {
    sessionId: SESSION,
    state: SESSION,
    code: "code-2",
    iss: ISSUER,
  });

  send.mockClear();
  returnWith(`code=code-3&error=access_denied&state=${SESSION}`);
  await expect(signIn()).rejects.toThrow("Could not sign in");
  expect(send).not.toHaveBeenCalledWith("mcp/oauth/complete", expect.anything());
});
