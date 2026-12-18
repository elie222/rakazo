import { expect, test } from "@playwright/test";
import type { McpServer } from "@rakazo/contracts";
import { MCP_OAUTH_CLIENT_REQUIRED } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import {
  captureScreenshot,
  chooseOption,
  completeOnboarding,
  openIntegrationsAdd,
  openUserSettings,
  signup,
} from "../helpers/helpers";
import { searchConsoleServer } from "./mcp-server-fixture";

test("a self-hosted member can find the server admin command without receiving access", async ({
  page,
}, testInfo) => {
  const email = `setup-${Date.now()}@rakazo.test`;
  await signup(page, email, "password12", "Server setup");
  await completeOnboarding(page);
  const settings = await openUserSettings(page);
  const search = settings.getByRole("searchbox");
  await search.fill("Server admin");
  await search.press("Enter");
  const setup = settings.getByRole("button", { name: "Set up admin", exact: true });
  await expect(setup).toBeFocused();
  await setup.click();
  await expect(settings.locator("code").filter({ hasText: "server-admin grant" })).toContainText(
    email,
  );
  await expect(settings.getByRole("link", { name: "Open admin" })).toHaveCount(0);
  await captureScreenshot(page, testInfo, "server-admin-setup");
});

test("ordinary accounts can add personal MCP connections without server setup", async ({
  page,
}, testInfo) => {
  await signup(page, `personal-mcp-${Date.now()}@rakazo.test`, "password12", "Personal MCP");
  await completeOnboarding(page);
  await page.goto("/integrations/setup");
  await expect(page.getByRole("heading", { name: "Add MCP server" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Search apps", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Server integrations" })).toBeHidden();
  for (const name of ["Composio", "Pipedream", "Executor"]) {
    await expect(page.getByRole("button", { name, exact: true })).toBeHidden();
  }
  await page.route("**/rpc/capabilities/catalogSearch", (route) =>
    route.fulfill({
      json: {
        json: {
          enabled: true,
          results: [
            {
              domain: "notion.example.test",
              name: "Notion",
              description: "",
              pageUrl: null,
              surfaces: [
                {
                  kind: "mcp",
                  slug: "notion",
                  source: "https://mcp.notion.example.test/mcp",
                  auth: { type: "oauth", headerName: null, note: null },
                },
              ],
            },
            {
              domain: "keyed.example.test",
              name: "Keyed tool",
              description: "",
              pageUrl: null,
              surfaces: [
                {
                  kind: "mcp",
                  slug: "keyed",
                  source: "https://mcp.keyed.example.test/mcp",
                  auth: { type: "header", headerName: "x-api-key", note: null },
                },
              ],
            },
          ],
        },
      },
    }),
  );
  const message = "The sign-in address does not match this server's configuration.";
  await page.route("**/rpc/mcp/servers/connect", (route) =>
    route.fulfill({
      status: 400,
      json: { json: { defined: false, code: "MCP_OAUTH_REDIRECT_MISMATCH", status: 400, message } },
    }),
  );
  await page.getByRole("textbox", { name: "Search apps", exact: true }).fill("Notion");
  await page.getByRole("button", { name: "Search integrations.sh", exact: true }).click();
  await expect(page.getByText("Notion", { exact: true })).toBeVisible();
  await expect(page.getByText("Keyed tool", { exact: true })).toBeHidden();
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText(message);
  await expect(page.getByRole("link", { name: "Troubleshoot", exact: true })).toHaveAttribute(
    "href",
    "https://rakazo.com/docs/troubleshooting/#mcp-oauth-redirect-mismatch",
  );
  await captureScreenshot(page, testInfo, "personal-mcp-callback-mismatch");
  await page.unroute("**/rpc/mcp/servers/connect");
  await page.route("**/rpc/mcp/servers/connect", (route) =>
    route.fulfill({
      json: { json: { server: { id: "notion" }, signIn: { status: "already_connected" } } },
    }),
  );
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(page.getByRole("button", { name: "Connected", exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "personal-mcp-without-server-admin");
});

test("GitHub is discoverable without a managed app catalog", async ({ page }, testInfo) => {
  await signup(page, `direct-mcp-${Date.now()}@rakazo.test`, "password12", "Direct MCP");
  await completeOnboarding(page);
  await page.route("**/rpc/connections/catalog", (route) => route.fulfill({ json: { json: [] } }));
  await page.getByRole("button", { name: "Connect apps", exact: true }).click();
  await page
    .getByRole("dialog", { name: "Integrations" })
    .getByRole("textbox", { name: "Search apps" })
    .fill("GitHub");
  const github = page.getByRole("button", { name: "Add GitHub", exact: true });
  await expect(github).toBeVisible();
  await captureScreenshot(page, testInfo, "integrations-github-search");
  await github.click();
  await expect(page.getByLabel("Personal access token", { exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "integrations-github-connect");
});

test("takes an OAuth client in the row of a custom MCP server that cannot register one", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  await signup(page, `mcp-custom-oauth-dcr-${stamp}@rakazo.test`, "password12", "MCP OAuth");
  await completeOnboarding(page);

  const message = "Incompatible auth server: does not support dynamic client registration";
  const servers: McpServer[] = [];
  let listReadsAfterSave = 0;
  let signInAttempts = 0;
  await page.context().route("**/rpc/mcp/servers/list", async (route) => {
    if (servers[0]?.oauthClientId) listReadsAfterSave += 1;
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ json: servers }),
    });
  });
  await page.context().route("**/rpc/mcp/assignments/all", async (route) => {
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ json: [] }) });
  });
  await page.context().route("**/rpc/mcp/servers/create", async (route) => {
    const { json } = route.request().postDataJSON() as { json: Record<string, unknown> };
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
  await page.context().route("**/rpc/mcp/servers/update", async (route) => {
    servers[0] = { ...servers[0], oauthClientId: "test-client" } as McpServer;
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ json: servers[0] }),
    });
  });
  await page.context().route("**/rpc/mcp/oauth/begin", async (route) => {
    signInAttempts += 1;
    if (signInAttempts > 2) {
      servers[0] = { ...servers[0], oauthStatus: "connected" } as McpServer;
      await route.fulfill({ json: { json: { status: "already_connected" } } });
      return;
    }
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
  const form = page.getByTestId("integrations-source-form");
  await form.getByLabel("Name", { exact: true }).fill("Custom MCP");
  await form.getByLabel("URL", { exact: true }).fill("https://mcp.custom.test/mcp");
  await chooseOption(form.getByLabel("Authentication", { exact: true }), "OAuth");
  await form.getByRole("button", { name: "Save and sign in", exact: true }).click();

  const server = page.getByTestId("registered-mcp-server");
  await expect(server).toContainText("Needs an OAuth client ID");
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(server.getByRole("button", { name: "Add client", exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "mcp-custom-oauth-client-required");
  await page.emulateMedia({ colorScheme: "dark" });
  await captureScreenshot(page, testInfo, "mcp-custom-oauth-client-required-dark");
  await page.emulateMedia({ colorScheme: "light" });

  await server.getByRole("button", { name: "Add client", exact: true }).click();
  await expect(server.getByLabel("Redirect URI", { exact: true })).toHaveValue(
    /\/mcp\/oauth\/callback$/,
  );
  await captureScreenshot(page, testInfo, "mcp-custom-oauth-add-client");
  await page.emulateMedia({ colorScheme: "dark" });
  await captureScreenshot(page, testInfo, "mcp-custom-oauth-add-client-dark");
  await page.emulateMedia({ colorScheme: "light" });
  await server.getByLabel("Client ID", { exact: true }).fill("test-client");
  await server.getByRole("button", { name: "Save and sign in", exact: true }).click();
  // The client is saved by now, and the form stays to say that sign-in failed.
  await expect(server.getByRole("alert")).toBeVisible();
  await expect(server.getByLabel("Client ID", { exact: true })).toHaveValue("test-client");
  expect(listReadsAfterSave).toBeGreaterThan(0);
  await server.getByRole("button", { name: "Save and sign in", exact: true }).click();
  await expect(server.getByTestId("mcp-oauth-client-setup")).toBeHidden();
  await expect(server.getByRole("button", { name: "Add client", exact: true })).toBeHidden();
});

test("MCP deletion stays pending until the server is removed", async ({ page }, testInfo) => {
  await signup(page, `mcp-delete-${Date.now()}@rakazo.test`, "password12", "MCP removal");
  await completeOnboarding(page);
  const servers = [searchConsoleServer];
  await page
    .context()
    .route("**/rpc/mcp/servers/list", (route) => route.fulfill({ json: { json: servers } }));
  await page.getByRole("button", { name: "Connect apps", exact: true }).click();
  await openIntegrationsAdd(page, "Manage MCP servers");

  const removal = deferred<void>();
  await page.context().route("**/rpc/mcp/servers/remove", async (route) => {
    await removal.promise;
    servers.length = 0;
    await route.fulfill({ json: { json: null } });
  });
  await page.getByRole("button", { name: "Actions for Search Console" }).click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  const dialog = page.getByRole("alertdialog");
  const confirm = dialog.getByRole("button", { name: "Delete" });
  await confirm.click();
  try {
    await expect(confirm).toBeDisabled();
    await expect(dialog.getByRole("button", { name: "Cancel" })).toBeDisabled();
    await captureScreenshot(page, testInfo, "mcp-server-delete-pending");
  } finally {
    removal.resolve();
  }
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId("mcp-server")).toHaveCount(0);
});
