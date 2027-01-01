import { mcpOAuthRequirementMessage } from "@rakazo/adapters";
import { MCP_OAUTH_CLIENT_REQUIRED, McpServerSchema, mcpServerConnection } from "@rakazo/contracts";
import { pluginServerSetup } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import { assertMcpRemoteEndpoint, filterValidMcpServerDtos, mcpServerDto } from "./mcp-servers.js";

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

  it("normalizes legacy hyphenated transport spellings so the DTO passes the output schema", () => {
    const oauth = {
      status: "connected" as const,
      clientId: "client-placeholder",
      authorizationServer: "https://issuer.example.test/?x=placeholder",
      credential: true,
      hasBearerToken: false,
      defaultClient: false,
    };
    const viewer = {
      spaceId: "space-1",
      managedOrganizationId: null,
      oauthRedirectUri: "https://app.example.test/mcp/oauth/callback",
    };
    const row = (transport: string) => ({
      id: "srv-1",
      spaceId: null,
      organizationId: null,
      slug: "mail",
      name: "mail",
      description: "",
      transport,
      endpoint: "https://mcp.example.test/mcp",
      command: null,
      args: [],
      hasArgs: false,
      env: {},
      files: {},
      headers: {},
      secretId: null,
      enabled: true,
      revision: 1,
      healthStatus: "unknown",
      healthMessage: null,
      healthToolCount: null,
      healthCheckedAt: null,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    });

    // Plugin mcp.json / docs and hand-edited rows use the hyphenated spelling;
    // the persisted DTO enum and the RPC output schema use the underscore form.
    for (const legacy of ["streamable-http", "http"]) {
      const dto = mcpServerDto(row(legacy), oauth, viewer);
      expect(dto.transport).toBe("streamable_http");
      expect(McpServerSchema.safeParse(dto).success).toBe(true);
    }
    for (const current of ["streamable_http", "sse", "stdio"]) {
      const dto = mcpServerDto(row(current), oauth, viewer);
      expect(dto.transport).toBe(current);
      expect(McpServerSchema.safeParse(dto).success).toBe(true);
    }
  });
});

describe("filterValidMcpServerDtos", () => {
  const oauth = {
    status: "connected" as const,
    clientId: "client-placeholder",
    authorizationServer: "https://issuer.example.test/",
    credential: true,
    hasBearerToken: false,
    defaultClient: false,
  };
  const viewer = {
    spaceId: "space-1",
    managedOrganizationId: null,
    oauthRedirectUri: "https://app.example.test/mcp/oauth/callback",
  };
  const row = (id: string, transport: string) => ({
    id,
    spaceId: null,
    organizationId: null,
    slug: "mail",
    name: "mail",
    description: "",
    transport,
    endpoint: "https://mcp.example.test/mcp",
    command: null,
    args: [],
    hasArgs: false,
    env: {},
    files: {},
    headers: {},
    secretId: null,
    enabled: true,
    revision: 1,
    healthStatus: "unknown",
    healthMessage: null,
    healthToolCount: null,
    healthCheckedAt: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  });

  it("offers sign-in only for an unambiguous personal Google client and an exact preset", () => {
    const google = { ...oauth, authorizationServer: "https://accounts.google.com/" };
    const source = mcpServerDto(
      { ...row("gmail", "streamable_http"), endpoint: "https://gmailmcp.googleapis.com/mcp/v1" },
      google,
      viewer,
    );
    const target = (suffix = "") =>
      mcpServerDto(
        {
          ...row("search", "streamable_http"),
          endpoint: `https://searchconsole.googleapis.com/mcp${suffix}`,
        },
        { ...google, status: "none", clientId: null },
        viewer,
      );
    const other = {
      ...source,
      id: "drive",
      endpoint: "https://drivemcp.googleapis.com/mcp/v1",
      oauthClientId: "other",
    };
    expect(filterValidMcpServerDtos([target(), source]).map(mcpServerConnection)[0]).toBe(
      "needs_sign_in",
    );
    for (const rows of [
      [target("?custom"), source],
      [target(), source, other],
      [target(), { ...source, enabled: false }],
      [
        target(),
        { ...source, oauthAuthorizationServer: "https://accounts.google.com.example.test/" },
      ],
    ]) {
      expect(filterValidMcpServerDtos(rows).map(mcpServerConnection)[0]).toBe("needs_client");
    }
  });

  it("does not treat anonymous tool discovery as sign-in for a protected account", () => {
    const server = {
      ...row("mail", "streamable_http"),
      endpoint: "https://gmailmcp.googleapis.com/mcp/v1",
      healthStatus: "ok",
    };
    const unsigned = { ...oauth, status: "none" as const, clientId: null };
    const accounts = filterValidMcpServerDtos([
      mcpServerDto(server, oauth, viewer),
      mcpServerDto({ ...server, id: "second", accountOfId: server.id }, unsigned, viewer),
    ]);
    expect(accounts.map(mcpServerConnection)).toEqual(["connected", "needs_sign_in"]);
    expect(mcpServerConnection(mcpServerDto(server, unsigned, viewer))).toBe("needs_client");
    for (const client of [{ defaultClient: true }, { clientId: "client" }]) {
      expect(mcpServerConnection(mcpServerDto(server, { ...unsigned, ...client }, viewer))).toBe(
        "needs_sign_in",
      );
    }
    for (const auth of [{ hasBearerToken: true }, { hasRequestHeaders: true }]) {
      expect(mcpServerConnection(mcpServerDto(server, { ...unsigned, ...auth }, viewer))).toBe(
        "connected",
      );
    }
    expect(
      mcpServerConnection(
        mcpServerDto({ ...server, endpoint: "https://public.example.test" }, unsigned, viewer),
      ),
    ).toBe("connected");
  });

  it("gives the reason instead of a sign-in no client can complete", () => {
    const message = mcpOAuthRequirementMessage(["private_key_jwt"]);
    const failed = { ...row("money", "streamable_http"), healthStatus: "error" };
    const setupOf = (healthMessage: string, clientId: string | null) => {
      const server = { ...failed, healthMessage };
      // A refused sign-in leaves its saved details behind, which reads as "reconnect".
      const account = { ...oauth, status: "reconnect" as const, clientId };
      return pluginServerSetup(mcpServerDto(server, account, viewer), null, null, new Set());
    };
    expect(setupOf(message, null)).toMatchObject({
      state: "not_working",
      showSetup: false,
      showSignIn: false,
      blocked: message,
    });
    // A client entered by hand may still work, and so may another failure.
    expect(setupOf(message, "client")).toMatchObject({ showSignIn: true, blocked: null });
    expect(setupOf("connect ETIMEDOUT", null)).toMatchObject({ showSignIn: true, blocked: null });
  });

  it("offers sign-in after a failed account probe only when its own server can supply the client", () => {
    const parent = mcpServerDto(
      { ...row("parent", "streamable_http"), endpoint: "https://gmailmcp.googleapis.com/mcp/v1" },
      oauth,
      viewer,
    );
    const child: typeof parent = {
      ...parent,
      id: "child",
      accountOfId: parent.id,
      oauthStatus: "none",
      oauthClientId: null,
      health: { ...parent.health, status: "error", code: MCP_OAUTH_CLIENT_REQUIRED },
    };
    expect(filterValidMcpServerDtos([child, parent])[0]?.health.status).toBe("unknown");
    expect(
      filterValidMcpServerDtos([child, { ...parent, endpoint: "https://other.example.test" }])[0]
        ?.health.code,
    ).toBe(MCP_OAUTH_CLIENT_REQUIRED);
  });

  it("keeps valid and normalized DTOs and skips rows that fail the output schema", () => {
    const healthy = mcpServerDto(row("srv-good", "streamable_http"), oauth, viewer);
    const legacy = mcpServerDto(row("srv-legacy", "streamable-http"), oauth, viewer);
    // A DTO-like object that cannot satisfy the output schema stands in for a
    // corrupt row; it must be skipped instead of failing the whole list.
    const corrupt = { id: "srv-bad" } as never;

    const result = filterValidMcpServerDtos([healthy, legacy, corrupt]);

    expect(result.map((server) => server.id)).toEqual(["srv-good", "srv-legacy"]);
  });
});
