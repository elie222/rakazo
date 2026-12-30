import { describe, expect, it } from "vitest";
import {
  mcpApprovalProvider,
  mcpEndpointRequiresOAuthClient,
  mcpOAuthIssuerHint,
  mcpPresetClientRequirement,
} from "./mcp-oauth-issuers.js";
import { MCP_SOURCE_PRESETS } from "./mcp-source-presets.js";

describe("mcpOAuthIssuerHint", () => {
  it("matches known issuers by normalized origin regardless of path, slash, or query", () => {
    const expected = {
      name: "Google",
      accountPicker: true,
      personalHelpUrl:
        "https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=web&isAgent=true",
      helpUrl: "https://console.cloud.google.com/auth/clients/create",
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

describe("mcpEndpointRequiresOAuthClient", () => {
  it("flags every googleapis.com MCP preset as requiring a pre-registered OAuth client", () => {
    const googlePresets = MCP_SOURCE_PRESETS.filter(
      (preset) => preset.url && new URL(preset.url).hostname.endsWith(".googleapis.com"),
    );
    expect(googlePresets.length).toBeGreaterThan(0);
    for (const preset of googlePresets) {
      expect(mcpEndpointRequiresOAuthClient(preset.url), preset.id).toBe(true);
    }
  });

  it("limits the app ID requirement to the Ads endpoint and issuer", () => {
    expect(mcpEndpointRequiresOAuthClient("https://mcp.facebook.com/ads")).toBe(true);
    expect(mcpOAuthIssuerHint("https://www.facebook.com/ads")).toMatchObject({
      requiresClientSecret: false,
      restrictedRegistration: true,
    });
    for (const path of ["devtools", "whatsapp_business_tools", "ads-other"]) {
      expect(mcpEndpointRequiresOAuthClient(`https://mcp.facebook.com/${path}`)).toBe(false);
      expect(mcpOAuthIssuerHint(`https://www.facebook.com/${path}`)).toBeUndefined();
    }
  });

  it("requires a public OAuth client ID without a secret for X MCP", () => {
    expect(mcpEndpointRequiresOAuthClient("https://api.x.com/mcp")).toBe(true);
    expect(mcpPresetClientRequirement("https://api.x.com/mcp")).toEqual({
      name: "X",
      helpUrl: "https://developer.x.com",
      requiresClientSecret: false,
    });
    expect(mcpOAuthIssuerHint("https://api.x.com")).toEqual({
      name: "X",
      helpUrl: "https://developer.x.com",
      requiresClientSecret: false,
    });
  });
  it("works when URL.canParse is undefined", () => {
    const originalCanParse = Object.getOwnPropertyDescriptor(URL, "canParse");
    Object.defineProperty(URL, "canParse", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    try {
      expect(mcpPresetClientRequirement("https://gmailmcp.googleapis.com/mcp/v1")).toEqual({
        requiresClientSecret: true,
      });
      expect(mcpPresetClientRequirement("not-a-url")).toBeUndefined();
      expect(mcpOAuthIssuerHint("https://accounts.google.com")).toMatchObject({ name: "Google" });
    } finally {
      if (originalCanParse) {
        Object.defineProperty(URL, "canParse", originalCanParse);
      }
    }
  });
});

it("attributes approvals only to known secure provider endpoints", () => {
  expect(mcpApprovalProvider("https://gmailmcp.googleapis.com/mcp/v1")).toBe("Google");
  expect(mcpApprovalProvider("https://gmailmcp.googleapis.com.example.test")).toBeUndefined();
  expect(mcpApprovalProvider("https://unlisted.googleapis.com")).toBeUndefined();
  expect(mcpApprovalProvider("http://gmailmcp.googleapis.com")).toBeUndefined();
  expect(mcpApprovalProvider("https://gmailmcp.googleapis.com:444")).toBeUndefined();
});
