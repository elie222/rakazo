import type { Route } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type { McpOAuthClientSummary, McpServer } from "@rakazo/contracts";
import {
  captureScreenshot,
  chooseOption,
  completeOnboarding,
  openIntegrationsAdd,
  signup,
} from "../helpers/helpers";

function gmail(
  spaceId: string,
  id: string,
  name: string,
  accountOfId: string | null = null,
): McpServer {
  return {
    id,
    spaceId,
    slug: id,
    name,
    description: "",
    transport: "streamable_http",
    endpoint: "https://mcp.gmail.test/mcp",
    command: null,
    hasArgs: false,
    envKeys: [],
    fileKeys: [],
    headerKeys: [],
    hasSecret: false,
    oauthStatus: "connected",
    oauthClientId: null,
    accountOfId,
    enabled: true,
    verbatimResults: false,
    revision: 1,
    health: { status: "ok", message: null, toolCount: 12, checkedAt: "2026-11-01T00:00:00.000Z" },
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
  };
}

test("lists a server's accounts under it and adds one with a saved OAuth client", async ({
  page,
}, testInfo) => {
  await signup(page, `mcp-accounts-${Date.now()}@rakazo.test`, "password12", "MCP Accounts");
  await completeOnboarding(page);

  // Accounts are added from the server's own Space, so the listed servers live in this one.
  const me = await page.request.post("/rpc/me", { data: {} });
  const { spaceId } = (await me.json()).json as { spaceId: string };
  const servers = [
    gmail(spaceId, "gmail", "Gmail"),
    gmail(spaceId, "gmail-work", "Gmail (Work)", "gmail"),
    gmail(spaceId, "gmail-home", "Gmail (Home)", "gmail"),
  ];
  const savedClient: McpOAuthClientSummary = {
    id: "client-google-personal",
    name: "Google (Personal)",
    clientId: "personal-client.apps.example.test",
    hasSecret: true,
    authorizationServer: "https://accounts.example.test",
    serverCount: 1,
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
  };
  const stub = (path: string, json: unknown) =>
    page
      .context()
      .route(`**/rpc/${path}`, (route) =>
        route.fulfill({ contentType: "application/json", body: JSON.stringify({ json }) }),
      );
  await stub("mcp/servers/list", servers);
  await stub("mcp/assignments/all", []);
  await stub("mcp/oauthClients/list", [savedClient]);

  await page.getByRole("button", { name: "Connect apps", exact: true }).click();
  await openIntegrationsAdd(page, "Manage MCP servers");
  const rows = page.getByTestId("mcp-server");
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(2)).toContainText("Gmail (Home)");
  await captureScreenshot(page, testInfo, "mcp-server-accounts");

  await page.getByRole("button", { name: "Actions for Gmail", exact: true }).click();
  await page.getByRole("menuitem", { name: "Add account", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Add Gmail account" })).toBeVisible();
  await page.getByLabel("Account name", { exact: true }).fill("Personal");
  await chooseOption(page.getByLabel("Saved OAuth client", { exact: true }), "Google (Personal)");
  await expect(page.getByLabel("OAuth client ID (optional)")).toBeHidden();
  await captureScreenshot(page, testInfo, "mcp-server-add-account");
});

// Only members who may add local servers see "Add account" on one, so the account reads as such.
async function asLocalAdmin(route: Route, path: "me" | "bootstrap") {
  const response = await route.fetch();
  const body = (await response.json()) as { json?: Record<string, unknown> };
  const me = path === "me" ? body.json : (body.json?.me as Record<string, unknown> | undefined);
  if (me) Object.assign(me, { isAdmin: true, mcpStdioEnabled: true });
  await route.fulfill({ response, json: body });
}

test("adds an account of a local server with its own environment", async ({ page }, testInfo) => {
  await page.context().route("**/rpc/me", (route) => asLocalAdmin(route, "me"));
  await page.context().route("**/rpc/bootstrap", (route) => asLocalAdmin(route, "bootstrap"));
  await signup(page, `mcp-stdio-accounts-${Date.now()}@rakazo.test`, "password12", "MCP Local");
  await completeOnboarding(page);

  const me = await page.request.post("/rpc/me", { data: {} });
  const { spaceId } = (await me.json()).json as { spaceId: string };
  const drive: McpServer = {
    ...gmail(spaceId, "drive", "Drive"),
    transport: "stdio",
    endpoint: null,
    command: "drive-mcp",
    hasArgs: true,
    envKeys: ["DRIVE_TOKEN"],
  };
  const stub = (path: string, json: unknown) =>
    page
      .context()
      .route(`**/rpc/${path}`, (route) =>
        route.fulfill({ contentType: "application/json", body: JSON.stringify({ json }) }),
      );
  await stub("mcp/servers/list", [drive]);
  await stub("mcp/assignments/all", []);
  await stub("mcp/oauthClients/list", []);

  await page.getByRole("button", { name: "Connect apps", exact: true }).click();
  await openIntegrationsAdd(page, "Manage MCP servers");
  await page.getByRole("button", { name: "Actions for Drive", exact: true }).click();
  await page.getByRole("menuitem", { name: "Add account", exact: true }).click();
  await page.getByLabel("Account name", { exact: true }).fill("Work");
  await page.getByLabel("Name", { exact: true }).fill("DRIVE_TOKEN");
  await page.getByLabel("OAuth client ID (optional)").fill("work-client.apps.example.test");
  await expect(page.getByLabel("Authorization server")).toBeVisible();
  await captureScreenshot(page, testInfo, "mcp-server-add-local-account");
});
