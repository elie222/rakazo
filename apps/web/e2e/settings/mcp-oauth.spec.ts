import { createHash } from "node:crypto";
import type { Page, Route } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type { McpServer } from "@rakazo/contracts";
import { MCP_OAUTH_CLIENT_REQUIRED } from "@rakazo/contracts";
import { MCP_OAUTH_CHANNEL } from "../../src/lib/integrations/mcp-oauth-channel";
import {
  captureScreenshot,
  chooseOption,
  completeOnboarding,
  openIntegrationsAdd,
  openUserSettings,
  signup,
} from "../helpers/helpers";

async function mcpClientConsentUrl(
  page: Page,
  issuer: string,
  redirectUri = "https://client.example.test/callback",
) {
  await page.route(`${redirectUri}**`, (route) => route.fulfill({ body: "Returned to client" }));
  const registration = await page.request.post("/api/auth/oauth2/register", {
    data: { redirect_uris: [redirectUri], token_endpoint_auth_method: "none" },
  });
  expect(registration.status()).toBe(201);
  const { client_id: clientId } = (await registration.json()) as { client_id: string };
  const request = new URL("/api/auth/oauth2/authorize", issuer);
  request.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: createHash("sha256").update("v".repeat(43)).digest("base64url"),
    code_challenge_method: "S256",
    scope: "mcp:use",
    resource: `${issuer}/api/mcp`,
    state: "test-state",
  }).toString();
  const authorization = await page.request.get(request.href, {
    headers: { accept: "text/html" },
    maxRedirects: 0,
  });
  expect(authorization.status()).toBe(302);
  return authorization.headers().location!;
}

test("shows the account and permissions before an MCP client gets access", async ({
  page,
}, testInfo) => {
  const email = `mcp-consent-${Date.now()}@example.test`;
  const password = "password12";
  const issuer = new URL(testInfo.project.use.baseURL!).origin;
  const callbackOrigin = "http://127.0.0.1:45451";
  const consent = await mcpClientConsentUrl(page, issuer, `${callbackOrigin}/callback`);

  await signup(page, email, password, "MCP Tester");
  await page.goto(consent);
  await expect(page.getByRole("heading", { name: "Connect an MCP client" })).toBeVisible();
  await expect(page.getByText("127.0.0.1:45451", { exact: false })).toBeVisible();
  await expect(page.getByText(email, { exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "mcp-client-consent");
  await page.getByRole("button", { name: "Deny" }).click();
  await page.waitForURL(
    (url) =>
      url.origin === callbackOrigin &&
      url.searchParams.get("error") === "access_denied" &&
      url.searchParams.get("state") === "test-state",
  );
});

test("disconnects a signed-in MCP client in account settings", async ({ page }, testInfo) => {
  const issuer = new URL(testInfo.project.use.baseURL!).origin;
  const consent = await mcpClientConsentUrl(page, issuer);
  await signup(page, `mcp-disconnect-${Date.now()}@example.test`, "password12", "MCP Tester");
  await completeOnboarding(page);
  await page.goto(consent);
  await page.getByRole("button", { name: "Allow access", exact: true }).click();
  await page.waitForURL(
    (url) => url.origin === "https://client.example.test" && url.searchParams.has("code"),
  );
  await page.goto(`${issuer}/app`);

  const settings = await openUserSettings(page);
  const disconnect = settings.getByRole("button", { name: "Disconnect client.example.test" });
  await disconnect.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "mcp-client-access");
  await disconnect.click();
  const dialog = page.getByRole("alertdialog", { name: "Disconnect client.example.test?" });
  await dialog.getByRole("button", { name: "Disconnect", exact: true }).click();
  await expect(disconnect).toHaveCount(0);
});

test("connects an MCP server through the OAuth popup callback", async ({ page }, testInfo) => {
  const stamp = Date.now();
  await signup(page, `mcp-oauth-${stamp}@rakazo.test`, "password12", "MCP OAuth");
  await completeOnboarding(page);

  let oauthStatus: McpServer["oauthStatus"] = "none";
  let hasSecret = false;
  const server: McpServer = {
    id: "mcp-oauth-server",
    spaceId: "mcp-oauth-workspace",
    slug: "linear",
    name: "Linear MCP",
    description: "",
    transport: "streamable_http",
    endpoint: "https://mcp.linear.test/mcp",
    command: null,
    hasArgs: false,
    envKeys: [],
    fileKeys: [],
    headerKeys: [],
    hasSecret,
    oauthStatus,
    oauthClientId: null,
    enabled: true,
    verbatimResults: false,
    revision: 1,
    health: { status: "unknown", message: null, toolCount: null, checkedAt: null },
    createdAt: "2026-08-24T00:00:00.000Z",
    updatedAt: "2026-08-24T00:00:00.000Z",
  };
  const browserOrigin = new URL(page.url()).origin;
  let releaseCompletion = () => {};
  let markCompletionStarted = () => {};
  const completionGate = new Promise<void>((resolve) => {
    releaseCompletion = resolve;
  });
  const completionStarted = new Promise<void>((resolve) => {
    markCompletionStarted = resolve;
  });

  await page.context().route("**/rpc/mcp/servers/list", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ json: [{ ...server, hasSecret, oauthStatus }] }),
    });
  });
  await page.context().route("**/rpc/mcp/assignments/all", async (route) => {
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ json: [] }) });
  });
  await page.context().route("**/rpc/mcp/oauth/begin", async (route) => {
    expect(route.request().postDataJSON()).toEqual({
      json: {
        serverId: server.id,
        redirectUri: `${browserOrigin}/mcp/oauth/callback`,
      },
    });
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        json: {
          status: "authorization_required",
          sessionId: "mcp-oauth-session",
          authorizationUrl: `${browserOrigin}/mcp/oauth/callback?code=fake-code&state=mcp-oauth-session`,
        },
      }),
    });
  });
  await page.context().route("**/rpc/mcp/oauth/complete", async (route: Route) => {
    expect(route.request().postDataJSON()).toEqual({
      json: {
        sessionId: "mcp-oauth-session",
        code: "fake-code",
        state: "mcp-oauth-session",
      },
    });
    markCompletionStarted();
    await completionGate;
    oauthStatus = "connected";
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ json: { ok: true } }),
    });
  });

  await page.getByRole("button", { name: "Connect apps", exact: true }).click();
  await openIntegrationsAdd(page, "Manage MCP servers");
  await expect(page.getByText("Linear MCP", { exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "mcp-oauth-ready");

  const popupPromise = page.waitForEvent("popup");
  await page.getByRole("button", { name: "Connect OAuth", exact: true }).click();
  const popup = await popupPromise;
  await completionStarted;
  await expect(popup.getByText("Finishing MCP connection…", { exact: true })).toBeVisible();
  await captureScreenshot(popup, testInfo, "mcp-oauth-callback");

  releaseCompletion();
  await expect(page.getByRole("button", { name: "Connect OAuth", exact: true })).toBeHidden();
  await expect.poll(() => popup.isClosed()).toBe(true);
  await captureScreenshot(page, testInfo, "mcp-oauth-connected");
  await page.getByRole("button", { name: "Actions for Linear MCP", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: "Reconnect OAuth", exact: true })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Disconnect", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");

  oauthStatus = "reconnect";
  hasSecret = true;
  await page.evaluate((channelName) => {
    const channel = new BroadcastChannel(channelName);
    channel.postMessage({ type: "mcp-oauth-complete" });
    channel.close();
  }, MCP_OAUTH_CHANNEL);
  await expect(page.getByRole("button", { name: "Reconnect OAuth", exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "mcp-oauth-expired");
});

test("adds an MCP server with a pre-registered OAuth client", async ({ page }, testInfo) => {
  const stamp = Date.now();
  await signup(page, `mcp-oauth-client-${stamp}@rakazo.test`, "password12", "MCP OAuth");
  await completeOnboarding(page);

  const browserOrigin = new URL(page.url()).origin;
  const servers: McpServer[] = [];
  await page.context().route("**/rpc/mcp/servers/list", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ json: servers }),
    });
  });
  await page.context().route("**/rpc/mcp/servers/create*", async (route) => {
    const body = route.request().postDataJSON().json;
    const json = body.config ?? body;
    expect(json).toMatchObject({
      transport: "streamable_http",
      endpoint: "https://gmailmcp.example.test/mcp/v1",
      oauthClient: { clientId: "client-1.apps.example.test", clientSecret: "client-secret" },
    });
    const created: McpServer = {
      id: "mcp-oauth-client-server",
      spaceId: "mcp-oauth-workspace",
      slug: "gmail",
      name: "Gmail",
      description: "",
      transport: "streamable_http",
      endpoint: "https://gmailmcp.example.test/mcp/v1",
      command: null,
      hasArgs: false,
      envKeys: [],
      fileKeys: [],
      headerKeys: [],
      hasSecret: true,
      oauthStatus: "none",
      oauthClientId: "client-1.apps.example.test",
      enabled: true,
      verbatimResults: false,
      revision: 1,
      health: { status: "unknown", message: null, toolCount: null, checkedAt: null },
      createdAt: "2026-08-24T00:00:00.000Z",
      updatedAt: "2026-08-24T00:00:00.000Z",
    };
    servers.push(created);
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ json: created }),
    });
  });
  await page.context().route("**/rpc/mcp/servers/test", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ json: servers[0] }),
    });
  });

  await page.getByRole("button", { name: "Connect apps", exact: true }).click();
  await openIntegrationsAdd(page, "MCP server");

  await page.getByLabel("Server name").fill("Gmail");
  await page.getByLabel("Server URL").fill("https://gmailmcp.example.test/mcp/v1");
  await page.getByText("Advanced", { exact: true }).click();
  await expect(page.getByLabel("Redirect URI", { exact: true })).toHaveValue(
    `${browserOrigin}/mcp/oauth/callback`,
  );
  await page.getByLabel("OAuth client ID (optional)").fill("client-1.apps.example.test");
  await page.getByLabel("OAuth client secret (optional)").fill("client-secret");
  await captureScreenshot(page, testInfo, "mcp-oauth-client-form");

  await page.getByRole("button", { name: "Add server", exact: true }).click();
  await expect(page.getByText("Gmail", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Connect OAuth", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Add server", exact: true }).click();
  await page.getByText("Advanced", { exact: true }).click();
  await expect(page.getByLabel("OAuth client ID (optional)")).toHaveValue("");
  await expect(page.getByLabel("OAuth client secret (optional)")).toHaveValue("");
});

test("prefills the stored OAuth client ID when editing an MCP server", async ({
  page,
}, testInfo) => {
  await signup(page, `mcp-oauth-edit-${Date.now()}@rakazo.test`, "password12", "MCP OAuth");
  await completeOnboarding(page);

  const clientId = "client-1.apps.example.test";
  const server: McpServer = {
    id: "mcp-oauth-edit-server",
    spaceId: "mcp-oauth-workspace",
    slug: "notes",
    name: "Notes MCP",
    description: "",
    transport: "streamable_http",
    endpoint: "https://mcp.notes.test/mcp",
    command: null,
    hasArgs: false,
    envKeys: [],
    fileKeys: [],
    headerKeys: [],
    hasSecret: true,
    oauthStatus: "none",
    oauthClientId: clientId,
    oauthAuthorizationServer: null,
    enabled: true,
    verbatimResults: false,
    revision: 1,
    health: { status: "unknown", message: null, toolCount: null, checkedAt: null },
    createdAt: "2026-08-24T00:00:00.000Z",
    updatedAt: "2026-08-24T00:00:00.000Z",
  };
  await page
    .context()
    .route("**/rpc/mcp/servers/list", (route) => route.fulfill({ json: { json: [server] } }));
  await page
    .context()
    .route("**/rpc/mcp/assignments/all", (route) => route.fulfill({ json: { json: [] } }));

  await page.getByRole("button", { name: "Connect apps", exact: true }).click();
  await openIntegrationsAdd(page, "Manage MCP servers");
  const dialog = page.getByRole("dialog", { name: "MCP servers", exact: true });
  await dialog.getByRole("button", { name: "Actions for Notes MCP", exact: true }).click();
  await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
  await dialog.getByText("Advanced", { exact: true }).click();
  const clientIdInput = dialog.getByLabel("OAuth client ID (optional)", { exact: true });
  await expect(clientIdInput).toHaveValue(clientId);
  await clientIdInput.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "mcp-oauth-client-edit-prefilled");
});

test("adds a custom MCP server and signs it in with OAuth", async ({ page }, testInfo) => {
  const stamp = Date.now();
  await signup(page, `mcp-custom-oauth-${stamp}@rakazo.test`, "password12", "MCP OAuth");
  await completeOnboarding(page);

  const browserOrigin = new URL(page.url()).origin;
  const servers: McpServer[] = [];
  await page.context().route("**/rpc/mcp/servers/list", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ json: servers }),
    });
  });
  await page.context().route("**/rpc/mcp/assignments/all", async (route) => {
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ json: [] }) });
  });
  await page.context().route("**/rpc/mcp/servers/create*", async (route) => {
    const body = route.request().postDataJSON().json;
    const json = body.config ?? body;
    expect(json).toMatchObject({
      name: "Custom MCP",
      transport: "streamable_http",
      endpoint: "https://mcp.custom.test/mcp",
      slug: "custom-mcp",
    });
    const created: McpServer = {
      id: "mcp-custom-oauth-server",
      spaceId: "mcp-oauth-workspace",
      slug: String(json.slug),
      name: "Custom MCP",
      description: "",
      transport: "streamable_http",
      endpoint: "https://mcp.custom.test/mcp",
      command: null,
      hasArgs: false,
      envKeys: [],
      fileKeys: [],
      headerKeys: [],
      hasSecret: false,
      oauthStatus: "none",
      oauthClientId: null,
      enabled: true,
      verbatimResults: false,
      revision: 1,
      health: { status: "unknown", message: null, toolCount: null, checkedAt: null },
      createdAt: "2026-08-24T00:00:00.000Z",
      updatedAt: "2026-08-24T00:00:00.000Z",
    };
    servers.push(created);
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ json: created }),
    });
  });
  await page.context().route("**/rpc/mcp/oauth/begin", async (route) => {
    expect(route.request().postDataJSON()).toEqual({
      json: {
        serverId: "mcp-custom-oauth-server",
        redirectUri: `${browserOrigin}/mcp/oauth/callback`,
      },
    });
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        json: {
          status: "authorization_required",
          sessionId: "mcp-custom-oauth-session",
          authorizationUrl: `${browserOrigin}/mcp/oauth/callback?code=fake-code&state=mcp-custom-oauth-session`,
        },
      }),
    });
  });
  await page.context().route("**/rpc/mcp/oauth/complete", async (route) => {
    servers[0] = { ...servers[0], oauthStatus: "connected" } as McpServer;
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ json: { ok: true } }),
    });
  });

  await page.getByRole("button", { name: "Connect apps", exact: true }).click();
  await openIntegrationsAdd(page, "MCP server");
  const form = page.getByRole("dialog", { name: "MCP servers" });
  await form.getByLabel("Server name", { exact: true }).fill("Custom MCP");
  await form.getByLabel("Server URL", { exact: true }).fill("https://mcp.custom.test/mcp");
  await chooseOption(form.getByLabel("Authentication", { exact: true }), "OAuth");
  // The browser sign-in replaces a typed credential.
  await expect(form.getByLabel("Credential", { exact: true })).toHaveCount(0);
  await captureScreenshot(page, testInfo, "mcp-custom-oauth-form");

  const popupPromise = page.waitForEvent("popup");
  await form.getByRole("button", { name: "Save and sign in", exact: true }).click();
  const popup = await popupPromise;
  await expect.poll(() => popup.isClosed()).toBe(true);

  const server = page.getByTestId("mcp-server");
  await expect(server.getByText("Custom MCP", { exact: true })).toBeVisible();
  await server.getByRole("button", { name: "Actions for Custom MCP" }).click();
  await expect(page.getByRole("menuitem", { name: "Reconnect OAuth" })).toBeVisible();
  await captureScreenshot(page, testInfo, "mcp-custom-oauth-connected");
});

test("sends a custom MCP server without client registration to its settings", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  await signup(page, `mcp-custom-oauth-dcr-${stamp}@rakazo.test`, "password12", "MCP OAuth");
  await completeOnboarding(page);

  const message = "Incompatible auth server: does not support dynamic client registration";
  const servers: McpServer[] = [];
  await page.context().route("**/rpc/mcp/servers/list", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ json: servers }),
    });
  });
  await page.context().route("**/rpc/mcp/assignments/all", async (route) => {
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ json: [] }) });
  });
  await page.context().route("**/rpc/mcp/servers/create*", async (route) => {
    const body = route.request().postDataJSON().json;
    const json = body.config ?? body;
    const created: McpServer = {
      id: "mcp-custom-oauth-dcr-server",
      spaceId: "mcp-oauth-workspace",
      slug: String(json.slug),
      name: "Custom MCP",
      description: "",
      transport: "streamable_http",
      endpoint: "https://mcp.custom.test/mcp",
      command: null,
      hasArgs: false,
      envKeys: [],
      fileKeys: [],
      headerKeys: [],
      hasSecret: false,
      oauthStatus: "none",
      oauthClientId: null,
      enabled: true,
      verbatimResults: false,
      revision: 1,
      health: { status: "unknown", message: null, toolCount: null, checkedAt: null },
      createdAt: "2026-08-24T00:00:00.000Z",
      updatedAt: "2026-08-24T00:00:00.000Z",
    };
    servers.push(created);
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ json: created }),
    });
  });
  await page.context().route("**/rpc/mcp/oauth/begin", async (route) => {
    servers[0] = {
      ...servers[0],
      health: {
        status: "error",
        message,
        code: MCP_OAUTH_CLIENT_REQUIRED,
        toolCount: null,
        checkedAt: new Date().toISOString(),
      },
    } as McpServer;
    await route.fulfill({
      status: 400,
      contentType: "application/json",
      body: JSON.stringify({
        json: { defined: false, code: MCP_OAUTH_CLIENT_REQUIRED, status: 400, message },
      }),
    });
  });

  await page.getByRole("button", { name: "Connect apps", exact: true }).click();
  await openIntegrationsAdd(page, "MCP server");
  const form = page.getByRole("dialog", { name: "MCP servers" });
  await form.getByLabel("Server name", { exact: true }).fill("Custom MCP");
  await form.getByLabel("Server URL", { exact: true }).fill("https://mcp.custom.test/mcp");
  await chooseOption(form.getByLabel("Authentication", { exact: true }), "OAuth");
  await form.getByRole("button", { name: "Save and sign in", exact: true }).click();

  await expect(form.getByLabel("OAuth client ID (optional)")).toBeFocused();
  await expect(form.getByRole("alert")).toContainText("Needs an OAuth client ID");
  await captureScreenshot(page, testInfo, "mcp-custom-oauth-client-required");
});

test("asks for a client ID when the MCP server cannot register one", async ({ page }, testInfo) => {
  const stamp = Date.now();
  await signup(page, `mcp-oauth-dcr-${stamp}@rakazo.test`, "password12", "MCP OAuth");
  await completeOnboarding(page);

  const message = "Incompatible auth server: does not support dynamic client registration";
  let health: McpServer["health"] = {
    status: "unknown",
    message: null,
    toolCount: null,
    checkedAt: null,
  };
  const server: Omit<McpServer, "health"> = {
    id: "mcp-oauth-dcr-server",
    spaceId: "mcp-oauth-workspace",
    slug: "notes",
    name: "Notes MCP",
    description: "",
    transport: "streamable_http",
    endpoint: "https://mcp.notes.test/mcp",
    command: null,
    hasArgs: false,
    envKeys: [],
    fileKeys: [],
    headerKeys: [],
    hasSecret: false,
    oauthStatus: "none",
    oauthClientId: null,
    enabled: true,
    verbatimResults: false,
    revision: 1,
    createdAt: "2026-08-24T00:00:00.000Z",
    updatedAt: "2026-08-24T00:00:00.000Z",
  };
  await page.context().route("**/rpc/mcp/servers/list", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ json: [{ ...server, health }] }),
    });
  });
  await page.context().route("**/rpc/mcp/assignments/all", async (route) => {
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ json: [] }) });
  });
  await page.context().route("**/rpc/mcp/oauth/begin", async (route) => {
    health = {
      status: "error",
      message,
      code: MCP_OAUTH_CLIENT_REQUIRED,
      toolCount: null,
      checkedAt: new Date().toISOString(),
    };
    await route.fulfill({
      status: 400,
      contentType: "application/json",
      body: JSON.stringify({
        json: { defined: false, code: MCP_OAUTH_CLIENT_REQUIRED, status: 400, message },
      }),
    });
  });

  await page.getByRole("button", { name: "Connect apps", exact: true }).click();
  await openIntegrationsAdd(page, "Manage MCP servers");
  await page.getByRole("button", { name: "Connect OAuth", exact: true }).click();

  await expect(page.getByRole("dialog").getByRole("alert")).toHaveText("Needs an OAuth client ID");
  await expect(page.getByLabel("OAuth client ID (optional)")).toBeFocused();
  await captureScreenshot(page, testInfo, "mcp-oauth-client-required");
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await expect(page.getByTestId("mcp-health")).toContainText("Needs an OAuth client ID");
  await expect(page.getByRole("button", { name: "Connect OAuth", exact: true })).toBeHidden();
});

test("opens the OAuth client settings when the sign-in service refuses the server's address", async ({
  page,
}, testInfo) => {
  await signup(page, `mcp-oauth-resource-${Date.now()}@rakazo.test`, "password12", "MCP OAuth");
  await completeOnboarding(page);

  const server: McpServer = {
    id: "mcp-oauth-resource-server",
    spaceId: "mcp-oauth-workspace",
    slug: "notes",
    name: "Notes MCP",
    description: "",
    transport: "streamable_http",
    endpoint: "https://mcp.notes.test/mcp",
    command: null,
    hasArgs: false,
    envKeys: [],
    fileKeys: [],
    headerKeys: [],
    hasSecret: true,
    oauthStatus: "none",
    oauthClientId: "client-1.apps.example.test",
    oauthAuthorizationServer: null,
    enabled: true,
    verbatimResults: false,
    revision: 1,
    health: { status: "unknown", message: null, toolCount: null, checkedAt: null },
    createdAt: "2026-08-24T00:00:00.000Z",
    updatedAt: "2026-08-24T00:00:00.000Z",
  };
  const context = page.context();
  await context.route("**/rpc/mcp/servers/list", (route) =>
    route.fulfill({ json: { json: [server] } }),
  );
  await context.route("**/rpc/mcp/assignments/all", (route) =>
    route.fulfill({ json: { json: [] } }),
  );
  const sessionId = "mcp-oauth-resource-session";
  const refusal = new URL("/mcp/oauth/callback", page.url());
  refusal.search = new URLSearchParams({
    resource: "https://mcp.notes.test/mcp",
    error: "invalid_target",
    error_description: "The resource does not match the requested scopes.",
    state: sessionId,
  }).toString();
  await context.route("**/rpc/mcp/oauth/begin", (route) =>
    route.fulfill({
      json: {
        json: { status: "authorization_required", sessionId, authorizationUrl: refusal.href },
      },
    }),
  );

  await page.getByRole("button", { name: "Connect apps", exact: true }).click();
  await openIntegrationsAdd(page, "Manage MCP servers");
  const dialog = page.getByRole("dialog", { name: "MCP servers", exact: true });
  await dialog.getByRole("button", { name: "Connect OAuth", exact: true }).click();

  await expect(dialog.getByRole("alert")).toContainText(
    "add resource= to Authorization parameters.",
  );
  const params = dialog.getByLabel("Authorization parameters (optional)");
  await expect(params).toBeFocused();
  await expect(params).toBeInViewport({ ratio: 1 });
  await captureScreenshot(page, testInfo, "mcp-oauth-resource-refused");
  await page.emulateMedia({ colorScheme: "dark" });
  await captureScreenshot(page, testInfo, "mcp-oauth-resource-refused-dark");
});
