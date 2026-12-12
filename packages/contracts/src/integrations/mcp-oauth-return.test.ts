import { describe, expect, it } from "vitest";
import {
  MOBILE_MCP_OAUTH_STATE_PREFIX,
  mcpOAuthAppReturnUrl,
  mcpOAuthStatePrefix,
} from "./mcp-oauth-return.js";

describe("mcpOAuthAppReturnUrl", () => {
  it("hands an Exact sign-in back to Exact", () => {
    const state = `${mcpOAuthStatePrefix("exact")}session-1`;
    const url = new URL(mcpOAuthAppReturnUrl(new URLSearchParams({ code: "code-1", state }))!);
    expect(`${url.protocol}//${url.host}`).toBe("rakazo-exact://mcp-oauth");
    expect(url.searchParams.get("state")).toBe(state);
    expect(url.searchParams.get("code")).toBe("code-1");
  });

  it("hands a desktop sign-in back to the desktop app", () => {
    const state = `${mcpOAuthStatePrefix("desktop")}session-1`;
    const url = new URL(mcpOAuthAppReturnUrl(new URLSearchParams({ code: "code-1", state }))!);
    expect(`${url.protocol}//${url.host}`).toBe("rakazo://mcp-oauth");
    expect(url.searchParams.get("state")).toBe(state);
    expect(url.searchParams.get("code")).toBe("code-1");
  });

  it("hands a sign-in the app started back to the app with the provider's answer", () => {
    const state = `${MOBILE_MCP_OAUTH_STATE_PREFIX}session-1`;
    const url = new URL(mcpOAuthAppReturnUrl(new URLSearchParams({ code: "code-1", state }))!);

    expect(`${url.protocol}//${url.host}`).toBe("rakazo://mcp-oauth");
    expect(url.searchParams.get("code")).toBe("code-1");
    expect(url.searchParams.get("state")).toBe(state);
  });

  it("returns a refused sign-in to the app so it can close the browser", () => {
    const params = new URLSearchParams({
      error: "access_denied",
      state: `${MOBILE_MCP_OAUTH_STATE_PREFIX}session-1`,
    });

    expect(new URL(mcpOAuthAppReturnUrl(params)!).searchParams.get("error")).toBe("access_denied");
  });

  it("leaves a browser sign-in to the browser", () => {
    expect(mcpOAuthAppReturnUrl(new URLSearchParams({ code: "c", state: "session-1" }))).toBe(null);
    expect(mcpOAuthAppReturnUrl(new URLSearchParams({ error: "access_denied" }))).toBe(null);
  });
});
