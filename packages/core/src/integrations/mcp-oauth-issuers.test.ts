import { describe, expect, it } from "vitest";
import { mcpOAuthIssuerHint } from "./mcp-oauth-issuers.js";

describe("mcpOAuthIssuerHint", () => {
  it("matches a known issuer across paths, trailing slashes, and host casing", () => {
    const expected = {
      name: "Google",
      helpUrl:
        "https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=web&isAgent=true",
      requiresClientSecret: true,
      defaultAuthorizationParams: "access_type=offline&prompt=consent",
    };

    expect(mcpOAuthIssuerHint("https://accounts.google.com")).toEqual(expected);
    expect(mcpOAuthIssuerHint("https://accounts.google.com/")).toEqual(expected);
    expect(mcpOAuthIssuerHint("  HTTPS://ACCOUNTS.GOOGLE.COM/o/oauth2/v2/auth?x=1  ")).toEqual(
      expected,
    );
  });

  it("returns null for unknown, invalid, empty, or non-https-origin inputs", () => {
    expect(mcpOAuthIssuerHint(undefined)).toBeNull();
    expect(mcpOAuthIssuerHint(null)).toBeNull();
    expect(mcpOAuthIssuerHint("")).toBeNull();
    expect(mcpOAuthIssuerHint("   ")).toBeNull();
    expect(mcpOAuthIssuerHint("not a url")).toBeNull();
    expect(mcpOAuthIssuerHint("https://auth.example.test")).toBeNull();
    expect(mcpOAuthIssuerHint("http://accounts.google.com")).toBeNull();
    expect(mcpOAuthIssuerHint("mailto:user@accounts.google.com")).toBeNull();
    expect(mcpOAuthIssuerHint("constructor")).toBeNull();
    expect(mcpOAuthIssuerHint("__proto__")).toBeNull();
  });
});
