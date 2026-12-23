import { expect, test } from "@playwright/test";
import { deferred } from "@rakazo/core/test-async";
import {
  captureScreenshot,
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

test("an MCP server lists every saved header and takes another", async ({ page }, testInfo) => {
  await signup(page, `mcp-headers-${Date.now()}@rakazo.test`, "password12", "MCP headers");
  await completeOnboarding(page);
  const server = {
    ...searchConsoleServer,
    headerKeys: ["CF-Access-Client-Id", "CF-Access-Client-Secret"],
  };
  await page
    .context()
    .route("**/rpc/mcp/servers/list", (route) => route.fulfill({ json: { json: [server] } }));
  await page.getByRole("button", { name: "Connect apps", exact: true }).click();
  await openIntegrationsAdd(page, "Manage MCP servers");
  await page.getByRole("button", { name: "Actions for Search Console" }).click();
  await page.getByRole("menuitem", { name: "Edit" }).click();
  await page.getByRole("button", { name: "Advanced", exact: true }).click();
  const names = page.getByRole("textbox", { name: "Header name" });
  await expect(names).toHaveCount(2);
  await expect(names.nth(1)).toHaveValue("CF-Access-Client-Secret");
  await page.getByRole("button", { name: "Add header", exact: true }).click();
  await names.nth(2).fill("X-Team");
  const save = page.getByRole("button", { name: "Save", exact: true });
  await expect(save).toBeDisabled();
  await page.getByLabel("Header value").nth(2).fill("not-a-real-value");
  await expect(save).toBeEnabled();
  await captureScreenshot(page, testInfo, "mcp-server-headers");
});
