import { MCP_OAUTH_CLIENT_REQUIRED } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { parseMcpServerGroups } from "./mcp-groups/mcp-server-groups.js";
import { assertMcpRemoteEndpoint, MCP_OAUTH_PENDING_MESSAGE, mcpServerDto } from "./mcp-servers.js";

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
    const asMember = mcpServerDto(row, oauth, { spaceId: "space-1", managedOrganizationId: null });
    expect(asMember.oauthAuthorizationServer).toBeNull();
    const asManager = mcpServerDto(row, oauth, {
      spaceId: "space-1",
      managedOrganizationId: "org-1",
    });
    expect(asManager.oauthAuthorizationServer).toBe(oauth.authorizationServer);
  });
});

describe("mcpServerDto for a server the operator's client covers", () => {
  const groups = parseMcpServerGroups(
    JSON.stringify([
      {
        id: "google",
        name: "Google Workspace",
        issuer: "https://accounts.google.com/",
        clientId: "operator-client",
        clientSecret: "operator-secret",
        servers: [
          {
            name: "Gmail",
            url: "https://gmailmcp.googleapis.com/mcp/v1",
            scopes: "https://www.googleapis.com/auth/gmail.modify",
          },
        ],
      },
    ]),
  );
  const row = (endpoint: string, groupKey: string | null = null) => ({
    id: "server-1",
    spaceId: "space-1",
    slug: "gmail",
    name: "Gmail",
    description: "",
    transport: "streamable_http",
    endpoint,
    command: null,
    args: [],
    hasArgs: false,
    env: {},
    files: {},
    headers: {},
    secretId: null,
    groupKey,
    enabled: true,
    revision: 1,
    // What an earlier sign-in recorded before the operator's client applied.
    healthStatus: "error",
    healthMessage: "Incompatible auth server: does not support dynamic client registration",
    healthToolCount: null,
    healthCheckedAt: new Date(0),
    createdAt: new Date(0),
    updatedAt: new Date(0),
  });
  const failed = (endpoint: string) => mcpServerDto(row(endpoint));

  it("reads an earlier need for a client as waiting for sign-in", () => {
    const endpoint = "https://gmailmcp.googleapis.com/mcp/v1";
    expect(failed(endpoint).health.code).toBe(MCP_OAUTH_CLIENT_REQUIRED);
    const dto = mcpServerDto(row(endpoint), undefined, undefined, groups);
    expect(dto.health).toMatchObject({
      status: "unknown",
      message: MCP_OAUTH_PENDING_MESSAGE,
      code: null,
    });
  });

  it("still asks for a client at an address no group lists", () => {
    const dto = mcpServerDto(row("https://other.example.test/mcp"), undefined, undefined, groups);
    expect(dto.health.code).toBe(MCP_OAUTH_CLIENT_REQUIRED);
  });
});
