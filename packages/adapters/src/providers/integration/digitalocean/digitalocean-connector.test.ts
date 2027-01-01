import type { AdapterContext, ConnectorEvent } from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
import { describe, expect, it, vi } from "vitest";
import {
  DigitalOceanConnector,
  digitalOceanActionGatewayTokenFromEnv,
  digitalOceanConfigFromEnv,
  isDigitalOceanEnabled,
} from "./digitalocean-connector.js";

const TOKEN = "dop_v1_fake-token";
const context: AdapterContext = {
  operationId: "digitalocean-test",
  traceId: "digitalocean-test",
  spaceId: "space-example",
  userId: "user-example",
  signal: new AbortController().signal,
};

type Connection = { id: string; provider: string; user_id: string; status: string };

/** An in-memory Action Gateway answering the calls the connector makes. */
class FakeActionGateway {
  providers = [
    { name: "linear", display_name: "Linear", auth_types: ["oauth"] },
    { name: "gmail", display_name: "Gmail", auth_types: ["user_oauth_app"] },
    { name: "slack", display_name: "Slack", auth_types: ["user_oauth_app"] },
    {
      name: "jira",
      display_name: "Jira",
      auth_types: ["oauth"],
      connection_parameters: [{ key: "site_url", required: true }],
    },
  ];
  credentials = [
    {
      id: "cred-gmail",
      provider: "gmail",
      kind: "PROVIDER_CREDENTIAL_KIND_OAUTH_CLIENT",
      status: "PROVIDER_CREDENTIAL_STATUS_ACTIVE",
    },
  ];
  connections: Connection[] = [];
  endpoints: Array<{ id: string; name: string; actor_id: string; body: unknown }> = [];
  invokes: Array<{ endpoint: string | null; actor: string | null; body: unknown }> = [];
  created: unknown[] = [];
  invokeResult: unknown = { status: "succeeded", output: { ok: true } };
  invokeNotFound = false;
  endpointFiltersIgnored = false;

  readonly fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    expect(request.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    const route = `${request.method} ${url.host}${url.pathname}`;
    const body = request.method === "GET" ? undefined : await request.text();
    const json = body ? JSON.parse(body) : undefined;
    const base = "api.digitalocean.com/v2/action-gateway";
    if (route === `GET ${base}/tools/providers`)
      return Response.json({ providers: this.providers });
    if (route === `GET ${base}/provider-credentials`)
      return Response.json({ credentials: this.credentials });
    if (route === `GET ${base}/connections`) {
      const userId = url.searchParams.get("user_id") ?? "";
      const provider = url.searchParams.get("provider");
      const items = this.connections.filter(
        (connection) =>
          connection.user_id.includes(userId) &&
          connection.status !== "revoked" &&
          (!provider || connection.provider === provider),
      );
      return Response.json({ connections: items, pagination: { total: items.length } });
    }
    if (route === `POST ${base}/connections`) {
      this.created.push(json);
      const connection = {
        id: `conn-${json.provider}`,
        provider: json.provider,
        user_id: json.user_id,
        status: "pending",
      };
      this.connections.push(connection);
      return Response.json({
        connection,
        authorization: {
          connect_url: "https://cloud.digitalocean.com/security/connectlinks/confirm?token=t",
          expires_at: "2026-12-01T00:00:00Z",
        },
      });
    }
    if (request.method === "DELETE" && url.pathname.startsWith("/v2/action-gateway/connections/")) {
      const connection = this.connections.find(({ id }) => url.pathname.endsWith(`/${id}`));
      if (!connection) return Response.json({ id: "not_found", message: "nope" }, { status: 404 });
      connection.status = "revoked";
      return Response.json({ connection });
    }
    if (route === `GET ${base}/tools`) {
      const app = url.searchParams.get("toolkit_id");
      const tools = [
        {
          name: "list_issues",
          toolSlug: `${app}_list_issues`,
          description: "List issues",
          inputSchema: { type: "object", properties: {} },
          annotations: { readOnlyHint: true },
        },
      ];
      return Response.json({ tools, pagination: { total: tools.length } });
    }
    if (route === `GET ${base}/endpoints`) {
      const found = this.endpoints.filter(
        ({ name, actor_id }) =>
          this.endpointFiltersIgnored ||
          (name === url.searchParams.get("name") && actor_id === url.searchParams.get("actor_id")),
      );
      return Response.json({ endpoints: found, next_page_token: "" });
    }
    if (route === `POST ${base}/endpoints`) {
      const endpoint = {
        id: `endpoint-${this.endpoints.length + 1}`,
        name: json.name,
        actor_id: json.version.actor_id,
        body: json,
      };
      this.endpoints.push(endpoint);
      return Response.json({ endpoint }, { status: 201 });
    }
    if (route === "POST actions.do-ai.run/tools/invoke") {
      this.invokes.push({
        endpoint: request.headers.get("x-endpoint-id"),
        actor: request.headers.get("x-actor-id"),
        body: json,
      });
      if (this.invokeNotFound)
        return Response.json({ id: "not_found", message: "Not found" }, { status: 404 });
      return Response.json({ results: [{ index: 0, result: this.invokeResult }] });
    }
    return Response.json({ id: "not_found", message: `Unhandled ${route}` }, { status: 404 });
  });
}

function setup() {
  const gateway = new FakeActionGateway();
  const connector = new DigitalOceanConnector(
    { token: TOKEN, identitySecret: "fake-identity-secret" },
    { fetch: gateway.fetch },
  );
  return { gateway, connector };
}

async function connect(gateway: FakeActionGateway, connector: DigitalOceanConnector, app: string) {
  const { state } = await connector.begin({ provider: app, redirectUrl: "unused" }, context);
  const connection = gateway.connections.find(({ id }) => id === state);
  if (connection) connection.status = "active";
  return { ...context, connectedConnections: [connectedRow(app, state)] };
}

function connectedRow(app: string, ref: string) {
  return {
    id: `row-${app}`,
    connectorId: "digitalocean",
    externalId: app,
    displayName: app,
    providerRef: ref,
  };
}

async function collect(events: AsyncIterable<ConnectorEvent>) {
  const out: ConnectorEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

describe("digitalOceanConfigFromEnv", () => {
  it("is enabled only with a token outside the test runner", () => {
    const config = digitalOceanConfigFromEnv({
      digitaloceanActionGatewayToken: " token ",
      encryptionKey: "key",
    });
    expect(config).toEqual({ token: "token", identitySecret: "key" });
    expect(isDigitalOceanEnabled(config)).toBe(false);
    vi.stubEnv("VITEST", "");
    expect(isDigitalOceanEnabled(config)).toBe(true);
    expect(isDigitalOceanEnabled({ ...config, token: "" })).toBe(false);
    vi.unstubAllEnvs();
  });

  it("uses the deployment's DigitalOcean token unless Action Gateway has its own", () => {
    expect(digitalOceanActionGatewayTokenFromEnv({ DIGITALOCEAN_TOKEN: " shared " })).toBe(
      "shared",
    );
    expect(
      digitalOceanActionGatewayTokenFromEnv({
        DIGITALOCEAN_TOKEN: "shared",
        DIGITALOCEAN_ACTION_GATEWAY_TOKEN: "gateway",
      }),
    ).toBe("gateway");
    expect(digitalOceanActionGatewayTokenFromEnv({ DIGITALOCEAN_TOKEN: " " })).toBeUndefined();
  });
});

describe("DigitalOceanConnector", () => {
  it("lists apps one sign-in can connect, using the team's own OAuth app where one is required", async () => {
    const { connector } = setup();
    const catalog = await connector.catalog(context);
    expect(catalog.map(({ slug }) => slug)).toEqual(["linear", "gmail"]);
  });

  it("connects through the team credential and keeps the sign-in link and connection id", async () => {
    const { gateway, connector } = setup();
    const begun = await connector.begin({ provider: "gmail", redirectUrl: "unused" }, context);
    expect(begun).toEqual({
      authorizationUrl: "https://cloud.digitalocean.com/security/connectlinks/confirm?token=t",
      state: "conn-gmail",
      expiresAt: "2026-12-01T00:00:00Z",
    });
    expect(gateway.created).toEqual([
      {
        provider: "gmail",
        user_id: expect.stringMatching(/^rkz_[0-9a-f]{60}$/),
        credential: { team_credential: { credential_id: "cred-gmail" } },
      },
    ]);
    await connector.begin({ provider: "linear", redirectUrl: "unused" }, context);
    expect(gateway.created[1]).not.toHaveProperty("credential");
  });

  it("reports a connection ready and connected only once it is active for this person", async () => {
    const { gateway, connector } = setup();
    await connector.begin({ provider: "linear", redirectUrl: "unused" }, context);
    expect(await connector.connectionReady(context, "linear")).toBe(false);
    const [connection] = gateway.connections;
    if (!connection) throw new Error("no connection");
    connection.status = "active";
    gateway.connections.push({ ...connection, id: "other", user_id: `${connection.user_id}x` });
    expect(await connector.connectionReady(context, "linear")).toBe(true);
    expect(await connector.listConnectedRefs(context)).toEqual(["conn-linear"]);
    expect(await connector.connectionReady({ ...context, userId: "someone-else" }, "linear")).toBe(
      false,
    );
    expect(
      await connector.resolveConnectedAccountId(
        "user-example",
        "linear",
        "linear",
        [],
        "space-example",
      ),
    ).toBe("conn-linear");
  });

  it("runs a tool through one allow-all endpoint per person", async () => {
    const { gateway, connector } = setup();
    const connected = await connect(gateway, connector, "linear");
    const [tool] = await connector.discoverTools(connected);
    expect(tool?.readOnly).toBe(true);
    const call = {
      executionId: "execution-1",
      tool: tool?.name ?? "",
      args: { team: "eng" },
      route: tool?.route,
    };
    expect(await collect(connector.execute(call, connected))).toEqual([
      { type: "result", data: { ok: true } },
    ]);
    await collect(connector.execute(call, connected));
    expect(gateway.endpoints).toHaveLength(1);
    expect(gateway.endpoints[0]?.body).toMatchObject({
      version: { policy: { defaultAction: "allow" } },
    });
    expect(gateway.invokes[0]).toEqual({
      endpoint: "endpoint-1",
      actor: gateway.endpoints[0]?.actor_id,
      body: { tools: [{ tool: "linear_list_issues", arguments: { team: "eng" } }] },
    });
  });

  it("never sends a call through another person's endpoint", async () => {
    const { gateway, connector } = setup();
    gateway.endpoints.push({
      id: "endpoint-other",
      name: "rkz_other",
      actor_id: "rkz_other",
      body: {},
    });
    gateway.endpointFiltersIgnored = true;
    const connected = await connect(gateway, connector, "linear");
    const [tool] = await connector.discoverTools(connected);
    await collect(
      connector.execute(
        { executionId: "execution-1", tool: tool?.name ?? "", args: {}, route: tool?.route },
        connected,
      ),
    );
    expect(gateway.invokes[0]?.endpoint).toBe("endpoint-2");
  });

  it("does not resend a call after a 404 while its endpoint still exists", async () => {
    const { gateway, connector } = setup();
    const connected = await connect(gateway, connector, "linear");
    const [tool] = await connector.discoverTools(connected);
    gateway.invokeNotFound = true;
    const events = await collect(
      connector.execute(
        { executionId: "execution-1", tool: tool?.name ?? "", args: {}, route: tool?.route },
        connected,
      ),
    );
    expect(events).toEqual([
      { type: "error", reason: "invalid_request", message: expect.any(String) },
    ]);
    expect(gateway.invokes).toHaveLength(1);
  });

  it("asks to reconnect when the gateway needs the person to sign in again", async () => {
    const { gateway, connector } = setup();
    const connected = await connect(gateway, connector, "linear");
    const [tool] = await connector.discoverTools(connected);
    gateway.invokeResult = {
      status: "failed",
      error: { message: `bad ${TOKEN}` },
      _meta: { status: "requires_authorization" },
    };
    const call = {
      executionId: "execution-1",
      tool: tool?.name ?? "",
      args: {},
      route: tool?.route,
    };
    expect(await collect(connector.execute(call, connected))).toEqual([
      { type: "error", reason: "auth_required", message: "Reconnect linear." },
    ]);
    gateway.invokeResult = { status: "failed", error: { message: `bad ${TOKEN}` } };
    const [failure] = await collect(connector.execute(call, connected));
    expect(failure?.type === "error" && failure.message).not.toContain(TOKEN);
  });

  it("revokes a connection by id or by app, and treats one already gone as revoked", async () => {
    const { gateway, connector } = setup();
    await connect(gateway, connector, "linear");
    await connect(gateway, connector, "gmail");
    await connector.revoke("conn-linear", context);
    await connector.revoke("gmail", context);
    await connector.revoke("conn-missing", context);
    expect(gateway.connections.map(({ status }) => status)).toEqual(["revoked", "revoked"]);
  });

  it("marks a revoke that failed before deleting anything", async () => {
    const { gateway, connector } = setup();
    gateway.fetch.mockRejectedValueOnce(new Error("network down"));
    await expect(connector.revoke("linear", context)).rejects.toMatchObject({
      remoteRevokePreDelete: true,
    });
  });

  it("isolates caller abort signals during shared endpoint lookup", async () => {
    const { gateway, connector } = setup();
    const connected = await connect(gateway, connector, "linear");
    const [tool] = await connector.discoverTools(connected);
    const call = {
      executionId: "execution-1",
      tool: tool?.name ?? "",
      args: {},
      route: tool?.route,
    };

    let lookups = 0;
    const lookupStarted = deferred<void>();
    const releaseLookup = deferred<void>();
    const baseFetch = gateway.fetch.getMockImplementation()!;
    gateway.fetch.mockImplementation(async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname === "/v2/action-gateway/endpoints") {
        lookups++;
        lookupStarted.resolve();
        await releaseLookup.promise;
        expect(init?.signal?.aborted).toBe(false);
      }
      return baseFetch(input, init);
    });

    const firstAbort = new AbortController();
    const secondAbort = new AbortController();
    const first = collect(connector.execute(call, { ...connected, signal: firstAbort.signal }));
    await lookupStarted.promise;

    const second = collect(
      connector.execute(
        { ...call, executionId: "execution-2" },
        { ...connected, signal: secondAbort.signal },
      ),
    );

    const joining = new AbortController();
    const cancelled = collect(
      connector.execute(
        { ...call, executionId: "execution-3" },
        { ...connected, signal: joining.signal },
      ),
    );
    joining.abort();
    expect(await cancelled).toEqual([
      { type: "error", reason: "aborted", message: expect.any(String) },
    ]);
    firstAbort.abort();
    const firstEvents = await first;
    expect(firstEvents).toEqual([
      { type: "error", reason: "aborted", message: expect.any(String) },
    ]);

    releaseLookup.resolve();
    const secondEvents = await second;
    expect(lookups).toBe(1);
    expect(secondEvents).toEqual([{ type: "result", data: { ok: true } }]);
  });
});
