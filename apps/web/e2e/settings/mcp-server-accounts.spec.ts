import { expect, test } from "@playwright/test";
import type { McpOAuthClientSummary, McpServer } from "@rakazo/contracts";
import {
  captureScreenshot,
  chooseOption,
  completeOnboarding,
  openIntegrationsAdd,
  signup,
} from "../helpers/helpers";

function gmail(id: string, name: string, accountOfId: string | null = null): McpServer {
  return {
    id,
    spaceId: "mcp-accounts-workspace",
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

  const servers = [
    gmail("gmail", "Gmail"),
    gmail("gmail-work", "Gmail (Work)", "gmail"),
    gmail("gmail-home", "Gmail (Home)", "gmail"),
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
