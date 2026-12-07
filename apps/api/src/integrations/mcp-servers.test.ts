import { describe, expect, it } from "vitest";
import { assertMcpRemoteEndpoint, mcpServerDto } from "./mcp-servers.js";

describe("assertMcpRemoteEndpoint", () => {
  const withLookup = (code: string) =>
    ({
      env: {},
      remoteConnectors: {
        resolveHostname: async () => {
          throw Object.assign(new Error(`getaddrinfo ${code} tools.example.test`), { code });
        },
      },
    }) as never;

  it("says when the host does not exist instead of showing the lookup error", async () => {
    await expect(
      assertMcpRemoteEndpoint("https://tools.example.test/mcp", withLookup("ENOTFOUND")),
    ).rejects.toThrow(/^Connector URL host could not be found$/);
  });

  it("keeps other lookup failures as they are", async () => {
    await expect(
      assertMcpRemoteEndpoint("https://tools.example.test/mcp", withLookup("EAI_AGAIN")),
    ).rejects.toThrow("getaddrinfo EAI_AGAIN");
  });
});

describe("mcpServerDto", () => {
  it("shows a stored OAuth client's authorization server only to someone who can edit it", () => {
    const row = {
      id: "srv-1",
      spaceId: null,
      organizationId: "org-1",
      slug: "mail",
      name: "mail",
      description: "",
      transport: "stdio",
      endpoint: null,
      command: "npx",
      args: [],
      hasArgs: false,
      env: {},
      files: {},
      headers: {},
      secretId: "secret-1",
      enabled: true,
      revision: 1,
      healthStatus: "unknown",
      healthMessage: null,
      healthToolCount: null,
      healthCheckedAt: null,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    };
    const oauth = {
      status: "connected" as const,
      clientId: "client-placeholder",
      authorizationServer: "https://issuer.example.test/?x=placeholder",
      credential: true,
      hasBearerToken: false,
      defaultClient: false,
    };
    const oauthRedirectUri = "https://app.example.test/mcp/oauth/callback";
    const asMember = mcpServerDto(row, oauth, {
      spaceId: "space-1",
      managedOrganizationId: null,
      oauthRedirectUri,
    });
    expect(asMember.oauthAuthorizationServer).toBeNull();
    const asManager = mcpServerDto(row, oauth, {
      spaceId: "space-1",
      managedOrganizationId: "org-1",
      oauthRedirectUri,
    });
    expect(asManager.oauthAuthorizationServer).toBe(oauth.authorizationServer);
    expect(asManager.oauthRedirectUri).toBe(oauthRedirectUri);
  });
});
