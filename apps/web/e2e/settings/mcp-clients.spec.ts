import { expect, test } from "@playwright/test";
import type { McpOAuthClientSummary, McpServer } from "@rakazo/contracts";
import {
  captureScreenshot,
  completeOnboarding,
  openIntegrationsAdd,
  signup,
} from "../helpers/helpers";

const CREATED = "2026-11-01T00:00:00.000Z";

function server(spaceId: string, id: string, name: string, endpoint: string): McpServer {
  return {
    id,
    spaceId,
    slug: id,
    name,
    description: "",
    transport: "streamable_http",
    endpoint,
    command: null,
    hasArgs: false,
    envKeys: [],
    fileKeys: [],
    headerKeys: [],
    hasSecret: false,
    oauthStatus: "connected",
    oauthClientId: "personal-client.apps.example.test",
    oauthClientRefId: "client-google-personal",
    oauthClientName: "Google (Personal)",
    enabled: true,
    verbatimResults: false,
    revision: 1,
    health: { status: "ok", message: null, toolCount: 12, checkedAt: CREATED },
    createdAt: CREATED,
    updatedAt: CREATED,
  };
}

function savedClient(
  id: string,
  name: string,
  serverCount: number,
  authorizationServer: string | null,
): McpOAuthClientSummary {
  return {
    id,
    name,
    clientId: `${id}.apps.example.test`,
    hasSecret: true,
    authorizationServer,
    serverCount,
    createdAt: CREATED,
    updatedAt: CREATED,
  };
}

test("lists saved OAuth clients with the servers that use them", async ({ page }, testInfo) => {
  await signup(page, `mcp-clients-${Date.now()}@rakazo.test`, "password12", "MCP Clients");
  await completeOnboarding(page);

  const me = await page.request.post("/rpc/me", { data: {} });
  const { spaceId } = (await me.json()).json as { spaceId: string };
  const stub = (path: string, json: unknown) =>
    page
      .context()
      .route(`**/rpc/${path}`, (route) =>
        route.fulfill({ contentType: "application/json", body: JSON.stringify({ json }) }),
      );
  await stub("mcp/servers/list", [
    server(spaceId, "gmail", "Gmail", "https://mcp.gmail.test/mcp"),
    server(spaceId, "calendar", "Google Calendar", "https://mcp.calendar.test/mcp"),
  ]);
  await stub("mcp/assignments/all", []);
  await stub("mcp/oauthClients/list", [
    savedClient("client-google-personal", "Google (Personal)", 2, "https://accounts.example.test/"),
    savedClient("client-google-work", "Google (Work)", 0, null),
  ]);

  await page.getByRole("button", { name: "Connect apps", exact: true }).click();
  await openIntegrationsAdd(page, "Manage MCP servers");
  await page.getByRole("button", { name: "Saved OAuth clients", exact: true }).click();
  const rows = page.getByTestId("mcp-saved-oauth-client");
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText("2 servers");
  await captureScreenshot(page, testInfo, "mcp-saved-oauth-clients");
});
