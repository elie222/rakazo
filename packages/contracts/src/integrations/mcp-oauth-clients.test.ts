import { describe, expect, it } from "vitest";
import {
  McpOAuthClientCreateInput,
  McpOAuthClientUpdateInput,
  McpServerConfigInput,
} from "./mcp.js";

describe("MCP saved OAuth client contracts", () => {
  it("rejects specifying both inline oauthClient and oauthClientRefId on every transport", () => {
    const cases = [
      {
        transport: "streamable_http" as const,
        slug: "gmail",
        name: "Gmail",
        endpoint: "https://gmail.example.test/mcp",
        oauthClient: { clientId: "cid" },
        oauthClientRefId: "client-1",
      },
      {
        transport: "sse" as const,
        slug: "calendar",
        name: "Calendar",
        endpoint: "https://calendar.example.test/sse",
        oauthClient: { clientId: "cid" },
        oauthClientRefId: "client-1",
      },
      {
        transport: "stdio" as const,
        slug: "drive",
        name: "Drive",
        command: "npx",
        oauthClient: { clientId: "cid", authorizationServer: "https://accounts.example.test" },
        oauthClientRefId: "client-1",
      },
    ];
    for (const input of cases) {
      expect(McpServerConfigInput.safeParse(input).success).toBe(false);
    }
  });

  it("takes a new client to save only in place of an inline or saved one", () => {
    const base = {
      transport: "streamable_http" as const,
      slug: "gmail",
      name: "Gmail",
      endpoint: "https://gmail.example.test/mcp",
    };
    const newOAuthClient = { name: "Google", clientId: "cid" };
    expect(McpServerConfigInput.safeParse({ ...base, newOAuthClient }).success).toBe(true);
    expect(
      McpServerConfigInput.safeParse({ ...base, newOAuthClient, oauthClientRefId: "client-1" })
        .success,
    ).toBe(false);
    expect(
      McpServerConfigInput.safeParse({ ...base, newOAuthClient, oauthClient: { clientId: "cid" } })
        .success,
    ).toBe(false);
  });

  it("allows oauthClientRefId alone or when inline oauthClient is null", () => {
    expect(
      McpServerConfigInput.safeParse({
        transport: "streamable_http",
        slug: "gmail",
        name: "Gmail",
        endpoint: "https://gmail.example.test/mcp",
        oauthClient: null,
        oauthClientRefId: "client-1",
      }).success,
    ).toBe(true);
    expect(
      McpServerConfigInput.safeParse({
        transport: "streamable_http",
        slug: "gmail",
        name: "Gmail",
        endpoint: "https://gmail.example.test/mcp",
        oauthClient: { clientId: "cid" },
        oauthClientRefId: null,
      }).success,
    ).toBe(true);
  });

  it("validates saved OAuth client create and update inputs", () => {
    expect(
      McpOAuthClientCreateInput.safeParse({
        name: "Google (Personal)",
        clientId: "cid-1",
        clientSecret: "secret-1",
        authorizationServer: "https://accounts.example.test",
      }).success,
    ).toBe(true);
    expect(
      McpOAuthClientUpdateInput.safeParse({
        id: "client-1",
        clientSecret: "new-secret",
        clearSecret: true,
      }).success,
    ).toBe(false);
    expect(
      McpOAuthClientUpdateInput.safeParse({
        id: "client-1",
        name: "Google (Work)",
      }).success,
    ).toBe(true);
  });
});
