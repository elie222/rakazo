import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, signup } from "../helpers/helpers";

test("ordinary accounts can add personal MCP connections without server setup", async ({
  page,
}, testInfo) => {
  await signup(page, `personal-mcp-${Date.now()}@autobots.test`, "password12", "Personal MCP");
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
    "https://github.com/sahilsaini432/autobots/blob/HEAD/docs/troubleshooting.md#mcp-oauth-redirect-mismatch",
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
  await signup(page, `direct-mcp-${Date.now()}@autobots.test`, "password12", "Direct MCP");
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
