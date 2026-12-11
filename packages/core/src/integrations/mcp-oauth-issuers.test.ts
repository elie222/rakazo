import { describe, expect, it } from "vitest";
import { mcpOAuthIssuerHint } from "./mcp-oauth-issuers.js";

describe("mcpOAuthIssuerHint", () => {
  it("matches known issuers by normalized origin regardless of path, slash, or query", () => {
    const expected = {
      name: "Google",
      helpUrl:
        "https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=web&isAgent=true",
      requiresClientSecret: true,
      defaultAuthorizationParams: "access_type=offline&prompt=consent",
    };
    expect(mcpOAuthIssuerHint("https://accounts.google.com")).toEqual(expected);
    expect(mcpOAuthIssuerHint("https://accounts.google.com/")).toEqual(expected);
    expect(mcpOAuthIssuerHint("  https://accounts.google.com/o/oauth2/v2/auth?x=1  ")).toEqual(
      expected,
    );
  });

  it("returns undefined for unknown issuers and empty or malformed URLs", () => {
    expect(mcpOAuthIssuerHint("https://auth.example.test")).toBeUndefined();
    expect(mcpOAuthIssuerHint("http://accounts.google.com")).toBeUndefined();
    expect(mcpOAuthIssuerHint("")).toBeUndefined();
    expect(mcpOAuthIssuerHint("not-a-url")).toBeUndefined();
    expect(mcpOAuthIssuerHint(null)).toBeUndefined();
    expect(mcpOAuthIssuerHint(undefined)).toBeUndefined();
  });
});
