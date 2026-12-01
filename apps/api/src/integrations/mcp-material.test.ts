import { McpServerConfigInput } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { buildMcpUpdateMaterial as buildFromParsed } from "./mcp-material.js";

// The router parses an update before building its material, so the tests do too.
const buildMcpUpdateMaterial = (
  existing: Parameters<typeof buildFromParsed>[0],
  input: unknown,
  options?: Parameters<typeof buildFromParsed>[2],
) => buildFromParsed(existing, McpServerConfigInput.parse(input), options);

describe("buildMcpUpdateMaterial", () => {
  it("keeps the stored blob untouched when the update carries no credential data", () => {
    expect(
      buildMcpUpdateMaterial(
        {},
        {
          transport: "streamable_http",
          slug: "x",
          name: "x",
          endpoint: "https://mcp.example.test",
          headers: {},
        },
      ),
    ).toEqual({ action: "keep" });
  });

  it("clears a stored blob that holds only an empty env record", () => {
    expect(
      buildMcpUpdateMaterial(
        { env: {} },
        { transport: "stdio", slug: "x", name: "x", command: "/bin/mcp", args: [], env: {} },
      ),
    ).toEqual({ action: "store", material: {} });
  });

  it("clears a stored blob that holds only an empty headers record", () => {
    expect(
      buildMcpUpdateMaterial(
        { headers: {} },
        {
          transport: "streamable_http",
          slug: "x",
          name: "x",
          endpoint: "https://mcp.example.test",
          headers: {},
        },
      ),
    ).toEqual({ action: "store", material: {} });
  });

  it("clears an empty headers record left behind when a command change drops the arguments", () => {
    // A remote server that became stdio can hold `{ headers: {}, args }`; once the new
    // command discards the arguments, nothing real is left to store.
    expect(
      buildMcpUpdateMaterial(
        { headers: {}, args: ["--token", "old"] },
        { transport: "stdio", slug: "x", name: "x", command: "/bin/other", args: [], env: {} },
        { commandChanged: true },
      ),
    ).toEqual({ action: "store", material: {} });
  });

  it("clears the credential when an update removes every stored header", () => {
    expect(
      buildMcpUpdateMaterial(
        { headers: { Authorization: "Bearer fake-token" } },
        {
          transport: "streamable_http",
          slug: "x",
          name: "x",
          endpoint: "https://mcp.example.test",
          headers: {},
        },
      ),
    ).toEqual({ action: "store", material: {} });
  });

  it("keeps a material without container keys when nothing is supplied", () => {
    // A secret-less row reaches the builder as {} or with only synthesized empty
    // arguments; keep must stay keep so the caller neither stores nor clears a row.
    expect(
      buildMcpUpdateMaterial(
        { args: [] },
        { transport: "stdio", slug: "x", name: "x", command: "/bin/mcp", args: [], env: {} },
      ),
    ).toEqual({ action: "keep" });
  });

  it("stores a merged blob when a new secret is supplied, preserving OAuth state", () => {
    const existing = { secret: "old-token", oauth: { tokens: { access_token: "t" } } };
    const result = buildMcpUpdateMaterial(existing, {
      transport: "streamable_http",
      slug: "x",
      name: "x",
      endpoint: "https://mcp.example.test",
      headers: {},
      secret: "new-token",
    });
    expect(result).toEqual({
      action: "store",
      material: { secret: "new-token", oauth: { tokens: { access_token: "t" } } },
    });
  });

  it("persists env/headers even without any static secret (no silent drop)", () => {
    const result = buildMcpUpdateMaterial(
      {},
      {
        transport: "stdio",
        slug: "x",
        name: "x",
        command: "/bin/mcp",
        env: { API_KEY: "k" },
      },
    );
    expect(result).toEqual({ action: "store", material: { env: { API_KEY: "k" } } });
  });

  it("keeps a stored value sent back blank, and drops a name no longer sent", () => {
    const stored = {
      env: { API_KEY: "stored-key", OLD: "old" },
      files: { CREDS: "stored-file" },
      headers: { Authorization: "stored-header" },
    };
    expect(
      buildMcpUpdateMaterial(stored, {
        transport: "stdio",
        slug: "x",
        name: "x",
        command: "/bin/mcp",
        env: { API_KEY: "", REGION: "eu" },
        files: { CREDS: "" },
      }),
    ).toEqual({
      action: "store",
      material: {
        env: { API_KEY: "stored-key", REGION: "eu" },
        files: { CREDS: "stored-file" },
        headers: { Authorization: "stored-header" },
      },
    });
    expect(
      buildMcpUpdateMaterial(stored, {
        transport: "streamable_http",
        slug: "x",
        name: "x",
        endpoint: "https://mcp.example.test",
        headers: { Authorization: "", "X-Team": "t" },
      }),
    ).toMatchObject({
      action: "store",
      material: { headers: { Authorization: "stored-header", "X-Team": "t" } },
    });
  });

  it("never carries a stored header over to a new endpoint", () => {
    const update = buildMcpUpdateMaterial(
      { headers: { Authorization: "stored-header" } },
      {
        transport: "streamable_http",
        slug: "x",
        name: "x",
        endpoint: "https://other.example.test",
        headers: { Authorization: "" },
      },
      { clearOAuth: true, endpointChanged: true },
    );
    expect(JSON.stringify(update)).not.toContain("stored-header");
  });

  it("drops the old transport's credentials when a server switches transport", () => {
    expect(
      buildMcpUpdateMaterial(
        { headers: { "X-Api-Key": "stored-header" } },
        { transport: "stdio", slug: "x", name: "x", command: "npx", env: {} },
        { clearOAuth: true, endpointChanged: true, commandChanged: true },
      ),
    ).toEqual({ action: "store", material: {} });
    expect(
      buildMcpUpdateMaterial(
        { env: { TOKEN: "stored-env" } },
        {
          transport: "streamable_http",
          slug: "x",
          name: "x",
          endpoint: "https://mcp.example.test",
          headers: {},
        },
        { clearOAuth: true, endpointChanged: true, commandChanged: true },
      ),
    ).toEqual({ action: "store", material: {} });
  });

  it("drops the stored token and blank headers at a new endpoint, keeping what is typed", () => {
    const existing = { secret: "stored-token", headers: { "X-Api-Key": "stored-header" } };
    const moved = {
      transport: "streamable_http",
      slug: "x",
      name: "x",
      endpoint: "https://other.example.test",
      headers: { "X-Api-Key": "" },
    };
    const options = { clearOAuth: true, endpointChanged: true };
    expect(buildMcpUpdateMaterial(existing, moved, options)).toEqual({
      action: "store",
      material: {},
    });
    expect(
      buildMcpUpdateMaterial(
        existing,
        { ...moved, secret: "new-token", headers: { "X-Api-Key": "new-header" } },
        options,
      ),
    ).toEqual({
      action: "store",
      material: { secret: "new-token", headers: { "X-Api-Key": "new-header" } },
    });
  });

  it("clearing removes static credentials but keeps OAuth state", () => {
    const existing = { secret: "token", env: { A: "b" }, oauth: { tokens: { access_token: "t" } } };
    const result = buildMcpUpdateMaterial(existing, {
      transport: "streamable_http",
      slug: "x",
      name: "x",
      endpoint: "https://mcp.example.test",
      headers: {},
      clearCredential: true,
    });
    expect(result).toEqual({
      action: "store",
      material: { oauth: { tokens: { access_token: "t" } } },
    });
  });

  it("clearing with no OAuth state yields an empty blob so the caller can delete the secret row", () => {
    const result = buildMcpUpdateMaterial(
      { secret: "token" },
      {
        transport: "streamable_http",
        slug: "x",
        name: "x",
        endpoint: "https://mcp.example.test",
        headers: {},
        clearCredential: true,
      },
    );
    expect(result).toEqual({ action: "store", material: {} });
  });

  it("clears OAuth state alone while preserving static credentials", () => {
    const result = buildMcpUpdateMaterial(
      { secret: "token", oauth: { tokens: { access_token: "endpoint-token" } } },
      {
        transport: "streamable_http",
        slug: "x",
        name: "x",
        endpoint: "https://new-mcp.example.test",
        headers: {},
      },
      { clearOAuth: true },
    );
    expect(result).toEqual({
      action: "store",
      material: { secret: "token" },
    });
  });

  it("deletes an OAuth-only blob when its endpoint changes", () => {
    const result = buildMcpUpdateMaterial(
      { oauth: { tokens: { access_token: "endpoint-token" } } },
      {
        transport: "streamable_http",
        slug: "x",
        name: "x",
        endpoint: "https://new-mcp.example.test",
        headers: {},
      },
      { clearOAuth: true },
    );
    expect(result).toEqual({ action: "store", material: {} });
  });

  describe("pre-registered OAuth client", () => {
    const remote = {
      transport: "streamable_http" as const,
      slug: "x",
      name: "x",
      endpoint: "https://mcp.example.test",
      headers: {},
    };
    const connected = {
      oauthClient: { client_id: "client-a", client_secret: "secret-a" },
      oauth: { tokens: { access_token: "t" } },
    };

    it("stores extra authorization parameters and treats a change as a new client", () => {
      const stored = {
        oauthClient: { client_id: "client-a", authorization_params: "access_type=offline" },
        oauth: { tokens: { access_token: "t" } },
      };
      expect(
        buildMcpUpdateMaterial(stored, {
          ...remote,
          oauthClient: { clientId: "client-a", authorizationParams: "access_type=offline" },
        }),
      ).toEqual({ action: "store", material: { ...stored } });
      expect(
        buildMcpUpdateMaterial(stored, {
          ...remote,
          oauthClient: {
            clientId: "client-a",
            authorizationParams: "access_type=offline&prompt=consent",
          },
        }),
      ).toEqual({
        action: "store",
        material: {
          oauthClient: {
            client_id: "client-a",
            authorization_params: "access_type=offline&prompt=consent",
          },
        },
      });
    });

    it("stores a client supplied on update", () => {
      expect(
        buildMcpUpdateMaterial(
          {},
          { ...remote, oauthClient: { clientId: "client-a", clientSecret: "secret-a" } },
        ),
      ).toEqual({
        action: "store",
        material: {
          oauthClient: { client_id: "client-a", client_secret: "secret-a" },
        },
      });
    });

    it("keeps the client and its grant when the update leaves the client out", () => {
      expect(buildMcpUpdateMaterial(connected, remote)).toEqual({
        action: "store",
        material: { ...connected },
      });
    });

    it("keeps the stored secret and grant when the same client ID is resent without one", () => {
      expect(
        buildMcpUpdateMaterial(connected, { ...remote, oauthClient: { clientId: "client-a" } }),
      ).toEqual({ action: "store", material: { ...connected } });
    });

    it("drops the grant when the client changes, since its tokens belong to the old client", () => {
      expect(
        buildMcpUpdateMaterial(connected, {
          ...remote,
          oauthClient: { clientId: "client-b", clientSecret: "secret-b" },
        }),
      ).toEqual({
        action: "store",
        material: {
          oauthClient: { client_id: "client-b", client_secret: "secret-b" },
        },
      });
    });

    it("does not carry the old secret over to a different client ID", () => {
      expect(
        buildMcpUpdateMaterial(connected, { ...remote, oauthClient: { clientId: "client-b" } }),
      ).toEqual({
        action: "store",
        material: { oauthClient: { client_id: "client-b" } },
      });
    });

    it("keeps the client's authorization server binding until the client changes", () => {
      const bound = {
        oauthClient: {
          client_id: "client-a",
          client_secret: "secret-a",
          authorization_server: "https://auth.example.test/",
        },
      };
      expect(
        buildMcpUpdateMaterial(bound, { ...remote, oauthClient: { clientId: "client-a" } }),
      ).toEqual({ action: "store", material: { ...bound } });
      expect(
        buildMcpUpdateMaterial(bound, {
          ...remote,
          oauthClient: { clientId: "client-a", clientSecret: "rotated" },
        }),
      ).toEqual({
        action: "store",
        material: {
          oauthClient: {
            client_id: "client-a",
            client_secret: "rotated",
            authorization_server: "https://auth.example.test/",
          },
        },
      });
    });

    it("removes the client and its grant when the update clears it", () => {
      expect(buildMcpUpdateMaterial(connected, { ...remote, oauthClient: null })).toEqual({
        action: "store",
        material: {},
      });
    });

    it("stores a new client's scope and leaves it out when empty", () => {
      expect(
        buildMcpUpdateMaterial(
          {},
          { ...remote, oauthClient: { clientId: "client-a", scope: "mail.read mail.send" } },
        ),
      ).toEqual({
        action: "store",
        material: {
          oauthClient: { client_id: "client-a", scope: "mail.read mail.send" },
        },
      });
      expect(
        buildMcpUpdateMaterial({}, { ...remote, oauthClient: { clientId: "client-a", scope: "" } }),
      ).toEqual({
        action: "store",
        material: { oauthClient: { client_id: "client-a" } },
      });
    });

    it("keeps the client and its grant when the same client is resent without a scope", () => {
      const scoped = {
        oauthClient: { client_id: "client-a", client_secret: "secret-a", scope: "mail.read" },
        oauth: { tokens: { access_token: "t" } },
      };
      expect(
        buildMcpUpdateMaterial(scoped, { ...remote, oauthClient: { clientId: "client-a" } }),
      ).toEqual({ action: "store", material: { ...scoped } });
    });

    it("clears the stored scope and its grant when the same client is resent with an empty one", () => {
      const scoped = {
        oauthClient: { client_id: "client-a", client_secret: "secret-a", scope: "mail.read" },
        oauth: { tokens: { access_token: "t" } },
      };
      expect(
        buildMcpUpdateMaterial(scoped, {
          ...remote,
          oauthClient: { clientId: "client-a", scope: "" },
        }),
      ).toEqual({
        action: "store",
        material: { oauthClient: { client_id: "client-a", client_secret: "secret-a" } },
      });
    });

    it("starts a client typed again at a new endpoint afresh, even a bound one", () => {
      expect(
        buildMcpUpdateMaterial(
          {
            oauthClient: {
              client_id: "client-a",
              client_secret: "secret-a",
              authorization_server: "https://auth.example.test/",
            },
          },
          {
            ...remote,
            endpoint: "https://other.example.test",
            oauthClient: { clientId: "client-a", clientSecret: "secret-b" },
          },
          { clearOAuth: true, endpointChanged: true },
        ),
      ).toEqual({
        action: "store",
        material: { oauthClient: { client_id: "client-a", client_secret: "secret-b" } },
      });
    });

    it("uses only what is supplied when an unbound client is resent at a new endpoint", () => {
      expect(
        buildMcpUpdateMaterial(
          { oauthClient: { client_id: "client-a", client_secret: "secret-a", scope: "read" } },
          {
            ...remote,
            endpoint: "https://other.example.test",
            oauthClient: { clientId: "client-a" },
          },
          { clearOAuth: true, endpointChanged: true },
        ),
      ).toEqual({ action: "store", material: { oauthClient: { client_id: "client-a" } } });
    });

    it("drops a client not yet bound to an authorization server when the endpoint changes", () => {
      expect(
        buildMcpUpdateMaterial(
          { oauthClient: { client_id: "client-a", client_secret: "secret-a" } },
          { ...remote, endpoint: "https://other.example.test" },
          { clearOAuth: true, endpointChanged: true },
        ),
      ).toEqual({ action: "store", material: {} });
      const bound = {
        oauthClient: {
          client_id: "client-a",
          authorization_server: "https://auth.example.test/",
        },
      };
      expect(
        buildMcpUpdateMaterial(
          bound,
          { ...remote, endpoint: "https://other.example.test" },
          { clearOAuth: true, endpointChanged: true },
        ),
      ).toEqual({ action: "store", material: bound });
    });

    it("keeps the scope and parameters when the same client is resent with a new secret", () => {
      const scoped = {
        oauthClient: {
          client_id: "client-a",
          client_secret: "secret-a",
          scope: "mail.read",
          authorization_params: "access_type=offline",
        },
      };
      expect(
        buildMcpUpdateMaterial(scoped, {
          ...remote,
          oauthClient: { clientId: "client-a", clientSecret: "rotated" },
        }),
      ).toEqual({
        action: "store",
        material: {
          oauthClient: {
            client_id: "client-a",
            client_secret: "rotated",
            scope: "mail.read",
            authorization_params: "access_type=offline",
          },
        },
      });
      expect(
        buildMcpUpdateMaterial(scoped, { ...remote, oauthClient: { clientId: "client-b" } }),
      ).toEqual({ action: "store", material: { oauthClient: { client_id: "client-b" } } });
    });

    it("drops the grant when the scope changes, since its tokens carry the old scope", () => {
      const scoped = {
        oauthClient: { client_id: "client-a", client_secret: "secret-a", scope: "mail.read" },
        oauth: { tokens: { access_token: "t" } },
      };
      expect(
        buildMcpUpdateMaterial(scoped, {
          ...remote,
          oauthClient: { clientId: "client-a", scope: "mail.read mail.send" },
        }),
      ).toEqual({
        action: "store",
        material: {
          oauthClient: {
            client_id: "client-a",
            client_secret: "secret-a",
            scope: "mail.read mail.send",
          },
        },
      });
    });

    describe("stdio authorization server", () => {
      const stdio = {
        transport: "stdio" as const,
        slug: "x",
        name: "x",
        command: "/bin/mcp",
        env: { TOKEN: "{{oauth.access_token}}" },
      };
      const bound = {
        oauthClient: {
          client_id: "client-a",
          client_secret: "secret-a",
          authorization_server: "https://accounts.example.test/",
          authorization_server_issuer: "https://accounts.example.test",
          scope: "mail.read",
        },
        oauth: { tokens: { access_token: "t" } },
      };
      const sameClient = {
        clientId: "client-a",
        scope: "mail.read",
        authorizationServer: "https://accounts.example.test",
      };

      it("stores the normalized authorization server for compatibility alongside the verbatim issuer", () => {
        expect(buildMcpUpdateMaterial({}, { ...stdio, oauthClient: sameClient })).toEqual({
          action: "store",
          material: {
            env: stdio.env,
            oauthClient: {
              client_id: "client-a",
              scope: "mail.read",
              authorization_server: "https://accounts.example.test/",
              authorization_server_issuer: "https://accounts.example.test",
            },
          },
        });
        expect(
          buildMcpUpdateMaterial(
            {},
            {
              ...stdio,
              oauthClient: {
                ...sameClient,
                authorizationServer: "https://oidc.example.test:8443/",
              },
            },
          ),
        ).toEqual({
          action: "store",
          material: {
            env: stdio.env,
            oauthClient: {
              client_id: "client-a",
              scope: "mail.read",
              authorization_server: "https://oidc.example.test:8443/",
              authorization_server_issuer: "https://oidc.example.test:8443/",
            },
          },
        });
      });

      it("keeps the grant when the same client is resent unchanged", () => {
        expect(buildMcpUpdateMaterial(bound, { ...stdio, oauthClient: sameClient })).toEqual({
          action: "store",
          material: { ...bound, env: stdio.env },
        });
      });

      it("drops the grant and the client secret when the authorization server changes", () => {
        expect(
          buildMcpUpdateMaterial(bound, {
            ...stdio,
            oauthClient: { ...sameClient, authorizationServer: "https://login.example.test" },
          }),
        ).toEqual({
          action: "store",
          material: {
            env: stdio.env,
            oauthClient: {
              client_id: "client-a",
              scope: "mail.read",
              authorization_server: "https://login.example.test/",
              authorization_server_issuer: "https://login.example.test",
            },
          },
        });
        expect(
          buildMcpUpdateMaterial(
            {
              ...bound,
              oauthClient: {
                ...bound.oauthClient,
                authorization_server: "https://accounts.example.test/tenant",
                authorization_server_issuer: "https://accounts.example.test/tenant",
              },
            },
            {
              ...stdio,
              oauthClient: {
                ...sameClient,
                authorizationServer: "https://accounts.example.test/tenant/",
              },
            },
          ),
        ).toEqual({
          action: "store",
          material: {
            env: stdio.env,
            oauthClient: {
              client_id: "client-a",
              scope: "mail.read",
              authorization_server: "https://accounts.example.test/tenant/",
              authorization_server_issuer: "https://accounts.example.test/tenant/",
            },
          },
        });
      });

      it("preserves client secret and grant when migrating a legacy root-slash stdio row", () => {
        const legacyBound = {
          oauthClient: {
            client_id: "client-a",
            client_secret: "secret-a",
            authorization_server: "https://accounts.example.test/",
            scope: "mail.read",
          },
          oauth: { tokens: { access_token: "t" } },
        };
        expect(buildMcpUpdateMaterial(legacyBound, { ...stdio, oauthClient: sameClient })).toEqual({
          action: "store",
          material: {
            env: stdio.env,
            oauthClient: {
              client_id: "client-a",
              client_secret: "secret-a",
              scope: "mail.read",
              authorization_server: "https://accounts.example.test/",
              authorization_server_issuer: "https://accounts.example.test",
            },
            oauth: { tokens: { access_token: "t" } },
          },
        });
        // Changing scope alongside the legacy migration still keeps the secret and clears the grant.
        expect(
          buildMcpUpdateMaterial(legacyBound, {
            ...stdio,
            oauthClient: { ...sameClient, scope: "mail.write" },
          }),
        ).toEqual({
          action: "store",
          material: {
            env: stdio.env,
            oauthClient: {
              client_id: "client-a",
              client_secret: "secret-a",
              scope: "mail.write",
              authorization_server: "https://accounts.example.test/",
              authorization_server_issuer: "https://accounts.example.test",
            },
          },
        });
        // Once `authorization_server_issuer` is stored, toggling the trailing slash keeps the
        // secret (same bare origin) but clears the grant.
        expect(
          buildMcpUpdateMaterial(
            {
              ...legacyBound,
              oauthClient: {
                ...legacyBound.oauthClient,
                authorization_server_issuer: "https://accounts.example.test/",
              },
            },
            { ...stdio, oauthClient: sameClient },
          ),
        ).toEqual({
          action: "store",
          material: {
            env: stdio.env,
            oauthClient: {
              client_id: "client-a",
              client_secret: "secret-a",
              scope: "mail.read",
              authorization_server: "https://accounts.example.test/",
              authorization_server_issuer: "https://accounts.example.test",
            },
          },
        });
      });

      it("aligns cached discoveryState on legacy root-slash migration while staying compatible with previous workers", () => {
        const legacyWithDiscovery = {
          oauthClient: {
            client_id: "client-a",
            client_secret: "secret-a",
            authorization_server: "https://accounts.example.test/",
            scope: "mail.read",
          },
          oauth: {
            tokens: { access_token: "t", refresh_token: "rt" },
            grantIssuer: "https://accounts.example.test/",
            discoveryState: {
              authorizationServerUrl: "https://accounts.example.test/",
              authorizationServerMetadata: {
                issuer: "https://accounts.example.test",
                authorization_endpoint: "https://accounts.example.test/authorize",
                token_endpoint: "https://accounts.example.test/token",
              },
            },
          },
        };
        const migrated = buildMcpUpdateMaterial(legacyWithDiscovery, {
          ...stdio,
          oauthClient: sameClient,
        });
        expect(migrated).toEqual({
          action: "store",
          material: {
            env: stdio.env,
            oauthClient: {
              client_id: "client-a",
              client_secret: "secret-a",
              scope: "mail.read",
              authorization_server: "https://accounts.example.test/",
              authorization_server_issuer: "https://accounts.example.test",
            },
            oauth: {
              tokens: { access_token: "t", refresh_token: "rt" },
              grantIssuer: "https://accounts.example.test",
              discoveryState: {
                authorizationServerUrl: "https://accounts.example.test",
                authorizationServerMetadata: {
                  issuer: "https://accounts.example.test",
                  authorization_endpoint: "https://accounts.example.test/authorize",
                  token_endpoint: "https://accounts.example.test/token",
                },
              },
            },
          },
        });
        // Previous-release workers check `authorization_server === new URL(authorizationServerUrl).href`.
        if (migrated.action !== "store") throw new Error("Expected store");
        const migratedDiscovery = migrated.material.oauth?.discoveryState as
          | { authorizationServerUrl: string }
          | undefined;
        if (!migratedDiscovery) throw new Error("Expected discoveryState");
        expect(migrated.material.oauthClient?.authorization_server).toBe(
          new URL(migratedDiscovery.authorizationServerUrl).href,
        );
        // Input object must remain unmutated.
        expect(legacyWithDiscovery.oauth.discoveryState.authorizationServerUrl).toBe(
          "https://accounts.example.test/",
        );
        expect(legacyWithDiscovery.oauth.grantIssuer).toBe("https://accounts.example.test/");

        // Metadata-less bare-origin stdio rows also align discoveryState and grantIssuer on resave.
        const legacyWithoutMetadata = {
          oauthClient: legacyWithDiscovery.oauthClient,
          oauth: {
            tokens: { access_token: "t", refresh_token: "rt" },
            grantIssuer: "https://accounts.example.test/",
            discoveryState: { authorizationServerUrl: "https://accounts.example.test/" },
          },
        };
        expect(
          buildMcpUpdateMaterial(legacyWithoutMetadata, { ...stdio, oauthClient: sameClient }),
        ).toEqual({
          action: "store",
          material: {
            env: stdio.env,
            oauthClient: {
              client_id: "client-a",
              client_secret: "secret-a",
              scope: "mail.read",
              authorization_server: "https://accounts.example.test/",
              authorization_server_issuer: "https://accounts.example.test",
            },
            oauth: {
              tokens: { access_token: "t", refresh_token: "rt" },
              grantIssuer: "https://accounts.example.test",
              discoveryState: { authorizationServerUrl: "https://accounts.example.test" },
            },
          },
        });

        // Saving an explicit trailing slash against slashless cached metadata clears the grant.
        expect(
          buildMcpUpdateMaterial(legacyWithDiscovery, {
            ...stdio,
            oauthClient: {
              ...sameClient,
              authorizationServer: "https://accounts.example.test/",
            },
          }),
        ).toEqual({
          action: "store",
          material: {
            env: stdio.env,
            oauthClient: {
              client_id: "client-a",
              client_secret: "secret-a",
              scope: "mail.read",
              authorization_server: "https://accounts.example.test/",
              authorization_server_issuer: "https://accounts.example.test/",
            },
          },
        });

        // When the provider really advertised a trailing slash, resaving slashless clears the
        // grant while resaving the matching trailing slash preserves it.
        const trailingSlashMetadata = {
          ...legacyWithDiscovery,
          oauth: {
            ...legacyWithDiscovery.oauth,
            discoveryState: {
              ...legacyWithDiscovery.oauth.discoveryState,
              authorizationServerMetadata: {
                ...legacyWithDiscovery.oauth.discoveryState.authorizationServerMetadata,
                issuer: "https://accounts.example.test/",
              },
            },
          },
        };
        expect(
          buildMcpUpdateMaterial(trailingSlashMetadata, { ...stdio, oauthClient: sameClient }),
        ).toEqual({
          action: "store",
          material: {
            env: stdio.env,
            oauthClient: {
              client_id: "client-a",
              client_secret: "secret-a",
              scope: "mail.read",
              authorization_server: "https://accounts.example.test/",
              authorization_server_issuer: "https://accounts.example.test",
            },
          },
        });
        expect(
          buildMcpUpdateMaterial(trailingSlashMetadata, {
            ...stdio,
            oauthClient: {
              ...sameClient,
              authorizationServer: "https://accounts.example.test/",
            },
          }),
        ).toEqual({
          action: "store",
          material: {
            env: stdio.env,
            oauthClient: {
              client_id: "client-a",
              client_secret: "secret-a",
              scope: "mail.read",
              authorization_server: "https://accounts.example.test/",
              authorization_server_issuer: "https://accounts.example.test/",
            },
            oauth: trailingSlashMetadata.oauth,
          },
        });
      });
    });

    it("keeps a remote client's first-use binding when the same client is resent", () => {
      const bound = {
        oauthClient: {
          client_id: "client-a",
          scope: "mail.read",
          authorization_server: "https://auth.example.test/",
        },
        oauth: { tokens: { access_token: "t" } },
      };
      expect(
        buildMcpUpdateMaterial(bound, {
          ...remote,
          oauthClient: { clientId: "client-a", scope: "mail.read" },
        }),
      ).toEqual({ action: "store", material: { ...bound } });
    });

    it("keeps the client when only the static credential is cleared", () => {
      expect(
        buildMcpUpdateMaterial(
          { ...connected, secret: "token" },
          { ...remote, clearCredential: true },
        ),
      ).toEqual({ action: "store", material: connected });
    });
  });

  it("replaces headers on update and leaves env untouched when the transport cannot express it", () => {
    const result = buildMcpUpdateMaterial(
      { secret: "s", env: { OLD: "x" }, headers: { Authorization: "a" } },
      {
        transport: "streamable_http",
        slug: "x",
        name: "x",
        endpoint: "https://mcp.example.test",
        headers: { Authorization: "b" },
      },
    );
    expect(result).toEqual({
      action: "store",
      material: { secret: "s", env: { OLD: "x" }, headers: { Authorization: "b" } },
    });
  });

  describe("stdio credential files", () => {
    const stdio = {
      transport: "stdio" as const,
      slug: "x",
      name: "x",
      command: "npx",
      args: [],
      env: {},
    };
    const template = '{"refresh_token":"{{oauth.refresh_token}}"}';

    it("stores supplied files with the rest of the material", () => {
      expect(
        buildMcpUpdateMaterial({}, { ...stdio, files: { CREDENTIALS_PATH: template } }),
      ).toEqual({ action: "store", material: { files: { CREDENTIALS_PATH: template } } });
    });

    it("replaces the stored files with the supplied set", () => {
      const result = buildMcpUpdateMaterial(
        { files: { OLD_PATH: "old", CREDENTIALS_PATH: "old" } },
        { ...stdio, files: { CREDENTIALS_PATH: template } },
      );
      expect(result).toEqual({
        action: "store",
        material: { files: { CREDENTIALS_PATH: template } },
      });
    });

    it("keeps the stored files when the update omits them", () => {
      const result = buildMcpUpdateMaterial(
        { files: { CREDENTIALS_PATH: template } },
        { ...stdio, env: { A: "b" } },
      );
      expect(result).toEqual({
        action: "store",
        material: { env: { A: "b" }, files: { CREDENTIALS_PATH: template } },
      });
    });

    it("removes the files when an empty set is supplied", () => {
      expect(
        buildMcpUpdateMaterial(
          { secret: "s", files: { CREDENTIALS_PATH: template } },
          { ...stdio, files: {} },
        ),
      ).toEqual({ action: "store", material: { secret: "s" } });
    });

    it("drops the files when the static credential is cleared", () => {
      const oauthClient = { client_id: "client-a" };
      expect(
        buildMcpUpdateMaterial(
          { oauthClient, files: { CREDENTIALS_PATH: template } },
          { ...stdio, files: { CREDENTIALS_PATH: template }, clearCredential: true },
        ),
      ).toEqual({ action: "store", material: { oauthClient } });
      expect(
        buildMcpUpdateMaterial(
          { files: { CREDENTIALS_PATH: template } },
          { ...stdio, clearCredential: true },
        ),
      ).toEqual({ action: "store", material: {} });
    });

    it("drops the files and arguments when the server is no longer stdio", () => {
      expect(
        buildMcpUpdateMaterial(
          { secret: "s", args: ["--api-key", "fake-key"], files: { CREDENTIALS_PATH: template } },
          {
            transport: "streamable_http",
            slug: "x",
            name: "x",
            endpoint: "https://mcp.example.test",
            headers: {},
          },
        ),
      ).toEqual({ action: "store", material: { secret: "s" } });
    });
  });

  describe("stdio arguments", () => {
    const stdio = { transport: "stdio", slug: "x", name: "x", command: "npx" } as const;

    it("stores new arguments in the material", () => {
      expect(buildMcpUpdateMaterial({}, { ...stdio, args: ["--api-key", "fake-key"] })).toEqual({
        action: "store",
        material: { args: ["--api-key", "fake-key"] },
      });
    });

    it("keeps the stored arguments when none are sent back", () => {
      expect(
        buildMcpUpdateMaterial({ args: ["--api-key", "fake-key"] }, { ...stdio, args: [] }),
      ).toEqual({ action: "store", material: { args: ["--api-key", "fake-key"] } });
    });

    it("does not hand stored arguments to a different command", () => {
      expect(
        buildMcpUpdateMaterial(
          { args: ["--api-key", "fake-key"] },
          { ...stdio, command: "uvx", args: [] },
          { commandChanged: true },
        ),
      ).toEqual({ action: "store", material: {} });
    });

    it("keeps the arguments when credentials are cleared", () => {
      expect(
        buildMcpUpdateMaterial(
          { args: ["serve"], env: { API_KEY: "k" } },
          { ...stdio, args: [], clearCredential: true },
        ),
      ).toEqual({ action: "store", material: { args: ["serve"] } });
    });
  });
});
