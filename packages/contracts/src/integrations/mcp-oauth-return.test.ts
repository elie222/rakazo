import { describe, expect, it } from "vitest";
import {
  MOBILE_MCP_OAUTH_STATE_PREFIX,
  matchesOAuthCallbackIss,
  mobileMcpOAuthReturnUrl,
  readOAuthCallbackIss,
} from "./mcp-oauth-return.js";

describe("mobileMcpOAuthReturnUrl", () => {
  it("hands a sign-in the app started back to the app with the provider's answer", () => {
    const state = `${MOBILE_MCP_OAUTH_STATE_PREFIX}session-1`;
    const url = new URL(
      mobileMcpOAuthReturnUrl(
        new URLSearchParams({ code: "code-1", state, iss: "https://auth.example.test" }),
      )!,
    );

    expect(`${url.protocol}//${url.host}`).toBe("rakazo://mcp-oauth");
    expect(url.searchParams.get("code")).toBe("code-1");
    expect(url.searchParams.get("state")).toBe(state);
    expect(url.searchParams.get("iss")).toBe("https://auth.example.test");
  });

  it("returns a refused sign-in to the app so it can close the browser", () => {
    const params = new URLSearchParams({
      error: "access_denied",
      state: `${MOBILE_MCP_OAUTH_STATE_PREFIX}session-1`,
    });

    expect(new URL(mobileMcpOAuthReturnUrl(params)!).searchParams.get("error")).toBe(
      "access_denied",
    );
  });

  it("leaves a browser sign-in to the browser", () => {
    expect(mobileMcpOAuthReturnUrl(new URLSearchParams({ code: "c", state: "session-1" }))).toBe(
      null,
    );
    expect(mobileMcpOAuthReturnUrl(new URLSearchParams({ error: "access_denied" }))).toBe(null);
  });
});

describe("RFC 9207 callback iss helpers", () => {
  it("reads decoded iss verbatim and rejects duplicate iss parameters", () => {
    expect(readOAuthCallbackIss(new URLSearchParams("code=c&state=s"))).toEqual({
      ok: true,
      iss: undefined,
    });
    expect(
      readOAuthCallbackIss(
        new URLSearchParams("code=c&state=s&iss=https%3A%2F%2Fauth.example.test%20"),
      ),
    ).toEqual({ ok: true, iss: "https://auth.example.test " });
    expect(
      readOAuthCallbackIss(
        new URLSearchParams("code=c&state=s&iss=https://auth.example.test&iss=https://evil.test"),
      ),
    ).toEqual({ ok: false });
  });

  it("verifies iss with exact string equality when required or present", () => {
    const required = { expectedIssuer: "https://auth.example.test", issRequired: true };
    expect(matchesOAuthCallbackIss("https://auth.example.test", required)).toBe(true);
    expect(matchesOAuthCallbackIss("https://auth.example.test/", required)).toBe(false);
    expect(matchesOAuthCallbackIss(undefined, required)).toBe(false);

    const optional = { expectedIssuer: "https://auth.example.test", issRequired: false };
    expect(matchesOAuthCallbackIss(undefined, optional)).toBe(true);
    expect(matchesOAuthCallbackIss("https://auth.example.test", optional)).toBe(true);
    expect(matchesOAuthCallbackIss("https://evil.example.test", optional)).toBe(false);
    expect(matchesOAuthCallbackIss("", optional)).toBe(false);
  });
});
