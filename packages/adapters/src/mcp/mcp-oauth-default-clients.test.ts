import { SecretStoreUnavailableError } from "@autobots/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import {
  defaultClientSecrets,
  deploymentClient,
  McpOAuthDefaultClientSettings,
  parseMcpOAuthDefaultClients,
} from "./mcp-oauth-default-clients.js";

describe("parseMcpOAuthDefaultClients", () => {
  it("reads nothing as no default clients", () => {
    expect(parseMcpOAuthDefaultClients(undefined)).toEqual({});
    expect(parseMcpOAuthDefaultClients("")).toEqual({});
    expect(parseMcpOAuthDefaultClients("  ")).toEqual({});
  });

  it("keys each client by its normalized issuer", () => {
    const clients = parseMcpOAuthDefaultClients(
      JSON.stringify({
        "https://issuer.example": {
          client_id: "client-1",
          client_secret: "secret-1",
          scope: "read write",
          authorization_params: "access_type=offline",
          servers: ["https://mcp.example.test/", "https://MCP2.example.test:443"],
        },
        "https://other.example/tenant": {
          client_id: "client-2",
          servers: ["https://mcp.example.test"],
        },
      }),
    );

    expect(clients).toEqual({
      "https://issuer.example/": {
        client_id: "client-1",
        client_secret: "secret-1",
        scope: "read write",
        authorization_params: "access_type=offline",
        servers: ["https://mcp.example.test", "https://mcp2.example.test"],
      },
      "https://other.example/tenant": {
        client_id: "client-2",
        servers: ["https://mcp.example.test"],
      },
    });
  });

  const entry = (fields: object) =>
    JSON.stringify({
      "https://issuer.example/": {
        client_id: "c",
        servers: ["https://mcp.example.test"],
        ...fields,
      },
    });

  it.each([
    ["malformed JSON", "{not json"],
    ["a JSON array", "[]"],
    ["a non-https issuer", '{"http://issuer.example/":{"client_id":"c"}}'],
    ["a key that is not a URL", '{"issuer":{"client_id":"c"}}'],
    ["an issuer with credentials", '{"https://user:pass@issuer.example/":{"client_id":"c"}}'],
    ["a missing client_id", entry({ client_id: undefined, client_secret: "unused-secret" })],
    ["an empty client_id", entry({ client_id: " " })],
    ["an unknown field", entry({ extra: 1 })],
    ["a reserved authorization parameter", entry({ authorization_params: "state=x" })],
    ["missing servers", entry({ servers: undefined })],
    ["empty servers", entry({ servers: [] })],
    ["servers that is not a list", entry({ servers: "https://mcp.example.test" })],
    ["a server that is not a URL", entry({ servers: ["mcp.example.test"] })],
    ["an http server", entry({ servers: ["http://mcp.example.test"] })],
    ["a server with credentials", entry({ servers: ["https://user:pass@mcp.example.test"] })],
    ["a server with a path", entry({ servers: ["https://mcp.example.test/mcp"] })],
    ["a server with a query", entry({ servers: ["https://mcp.example.test/?a=b"] })],
    ["a server with a fragment", entry({ servers: ["https://mcp.example.test/#a"] })],
    ["a wildcard server", entry({ servers: ["https://*.example.test"] })],
    [
      "the same issuer twice",
      '{"https://issuer.example":{"client_id":"a","servers":["https://m.example"]},"https://issuer.example/":{"client_id":"b","servers":["https://m.example"]}}',
    ],
  ])("refuses %s without echoing the value", (_name, raw) => {
    expect(() => parseMcpOAuthDefaultClients(raw)).toThrow(/^MCP_OAUTH_DEFAULT_CLIENTS /);
  });

  it("keeps a client secret out of its error", () => {
    expect(() => parseMcpOAuthDefaultClients(entry({ client_secret: "hunter2", bad: 1 }))).toThrow(
      /^(?!.*hunter2)/s,
    );
    expect(() =>
      parseMcpOAuthDefaultClients(
        entry({ client_secret: "hunter2", servers: ["https://u:hunter2@mcp.example.test"] }),
      ),
    ).toThrow(/^(?!.*hunter2)/s);
  });
});

describe("deploymentClient matching", () => {
  const at = (issuer: string | undefined) => ({
    oauth: { discoveryState: { authorizationServerUrl: issuer } },
  });
  const clients = parseMcpOAuthDefaultClients(
    '{"https://issuer.example":{"client_id":"c","servers":["https://mcp.example.test"]}}',
  );
  const expected = { client_id: "c", servers: ["https://mcp.example.test"] };
  const server = "https://mcp.example.test/mcp";

  it("matches the exact issuer only", () => {
    expect(deploymentClient(at("https://issuer.example"), clients, server)).toEqual(expected);
    expect(deploymentClient(at("https://issuer.example/"), clients, server)).toEqual(expected);
    expect(deploymentClient(at("https://issuer.example/tenant"), clients, server)).toBeUndefined();
    expect(deploymentClient(at("https://sub.issuer.example"), clients, server)).toBeUndefined();
    expect(deploymentClient(at("http://issuer.example"), clients, server)).toBeUndefined();
    expect(deploymentClient(at(undefined), clients, server)).toBeUndefined();
  });

  it("matches only a listed MCP server origin", () => {
    expect(
      deploymentClient(at("https://issuer.example"), clients, "https://mcp.example.test"),
    ).toEqual(expected);
    for (const unlisted of [
      "https://other.example.test/mcp",
      "https://sub.mcp.example.test/mcp",
      "http://mcp.example.test/mcp",
      "https://mcp.example.test:8443/mcp",
      null,
      undefined,
    ])
      expect(deploymentClient(at("https://issuer.example"), clients, unlisted)).toBeUndefined();
  });

  it("does not match inherited object keys", () => {
    expect(
      deploymentClient(at("https://issuer.example/__proto__"), clients, server),
    ).toBeUndefined();
  });
});

describe("defaultClientSecrets", () => {
  it("lists every configured secret", () => {
    const clients = parseMcpOAuthDefaultClients(
      JSON.stringify({
        "https://a.example": {
          client_id: "a",
          client_secret: "secret-a",
          servers: ["https://m.example"],
        },
        "https://b.example": { client_id: "b", servers: ["https://m.example"] },
      }),
    );

    expect(defaultClientSecrets(clients)).toEqual(["secret-a"]);
  });
});

describe("deploymentClient", () => {
  const clients = parseMcpOAuthDefaultClients(
    '{"https://issuer.example":{"client_id":"c","servers":["https://mcp.example.test"]}}',
  );
  const discovered = {
    oauth: { discoveryState: { authorizationServerUrl: "https://issuer.example" } },
  };
  const server = "https://mcp.example.test/mcp";

  it("applies when the user and the server registered no client", () => {
    expect(deploymentClient(discovered, clients, server)?.client_id).toBe("c");
  });

  it("yields to a client the user entered or the server registered", () => {
    expect(
      deploymentClient({ ...discovered, oauthClient: { client_id: "u" } }, clients, server),
    ).toBeUndefined();
    expect(
      deploymentClient(
        { oauth: { ...discovered.oauth, clientInformation: { client_id: "r" } } },
        clients,
        server,
      ),
    ).toBeUndefined();
  });

  it("never applies to a stdio server, which has no endpoint", () => {
    expect(deploymentClient(discovered, clients, null)).toBeUndefined();
  });

  it("refuses a server that answered discovery for an issuer it does not host", () => {
    const claimed = (tokenEndpoint: string, issuer = "https://issuer.example") => ({
      oauth: {
        discoveryState: {
          authorizationServerUrl: issuer,
          authorizationServerMetadata: { token_endpoint: tokenEndpoint },
        },
      },
    });

    // The listed server claims the operator's issuer but would receive the secret itself.
    expect(
      deploymentClient(claimed("https://mcp.example.test/token"), clients, server),
    ).toBeUndefined();
    // A provider's own token host is fine.
    expect(
      deploymentClient(claimed("https://tokens.example.test/token"), clients, server)?.client_id,
    ).toBe("c");
  });

  it("never throws on a stored endpoint or issuer that does not parse", () => {
    expect(deploymentClient(discovered, clients, "not a url")).toBeUndefined();
    expect(
      deploymentClient(
        { oauth: { discoveryState: { authorizationServerUrl: "nope" } } },
        clients,
        server,
      ),
    ).toBeUndefined();
  });
});

describe("McpOAuthDefaultClientSettings", () => {
  const environment = parseMcpOAuthDefaultClients(
    '{"https://env.example":{"client_id":"env","client_secret":"env-secret","servers":["https://m.example"]}}',
  );
  const saved = JSON.stringify({
    "https://admin.example/": {
      client_id: "admin",
      client_secret: "admin-secret",
      servers: ["https://m.example"],
    },
  });

  function settings(row: { ciphertext: string } | null) {
    const prisma = { integrationProviderConfig: { findUnique: vi.fn(async () => row) } };
    const store = { load: vi.fn(async () => saved) };
    return {
      settings: new McpOAuthDefaultClientSettings(prisma as never, store, environment),
      prisma,
      store,
    };
  }

  it("uses the environment's clients while an admin saved none", async () => {
    const { settings: defaults } = settings(null);
    expect(Object.keys(await defaults.load())).toEqual(["https://env.example/"]);
    expect(await defaults.usesFallback()).toBe(true);
  });

  it("reads a saved copy it cannot decrypt as no defaults instead of failing", async () => {
    const { settings: defaults, store } = settings({ ciphertext: "v1" });
    store.load.mockRejectedValueOnce(new Error("cannot decrypt"));
    expect(await defaults.load()).toEqual({});
    // So a refresh never takes the missing client for a removed one and drops the grant.
    expect(defaults.intact()).toBe(false);
  });

  it("fails while the store is down rather than reading no saved clients", async () => {
    const { settings: defaults, store } = settings({ ciphertext: "v1" });
    store.load.mockRejectedValueOnce(new SecretStoreUnavailableError());
    await expect(defaults.saved()).rejects.toBeInstanceOf(SecretStoreUnavailableError);
  });

  it("prefers the admin's clients over the environment's", async () => {
    const { settings: defaults, store } = settings({ ciphertext: "v1" });
    expect(Object.keys(await defaults.load())).toEqual(["https://admin.example/"]);
    expect(await defaults.usesFallback()).toBe(false);
    // Both stay redacted: the environment's could still sit in an older error.
    expect(defaults.secrets().sort()).toEqual(["admin-secret", "env-secret"]);
    // A rotated secret stays redacted: a session may still be using it.
    store.load.mockResolvedValueOnce(saved.replace("admin-secret", "rotated-secret"));
    await defaults.load();
    expect(defaults.secrets()).toEqual(
      expect.arrayContaining(["admin-secret", "rotated-secret", "env-secret"]),
    );
    store.load.mockClear();
    await Promise.all([defaults.load(), defaults.load()]);
    expect(store.load).toHaveBeenCalledTimes(1);
  });
});
