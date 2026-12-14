import { randomUUID } from "node:crypto";
import type { McpDefaultOAuthClients } from "@autobots/contracts";
import type { Route } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, signup } from "../helpers/helpers";

async function asAdmin(route: Route) {
  const response = await route.fetch();
  const body = (await response.json()) as { json?: Record<string, unknown> };
  const me = (body.json?.me ?? body.json) as Record<string, unknown> | undefined;
  if (me) me.isAdmin = true;
  await route.fulfill({ response, json: body });
}

test.afterEach(async ({ page }) => {
  // Finish intercepted responses before the browser context is disposed.
  await page.unrouteAll({ behavior: "wait" });
});

test("an admin adds an OAuth client every user's MCP servers can sign in with", async ({
  page,
}, testInfo) => {
  await signup(page, `mcp-default-clients-${randomUUID()}@autobots.test`, "password12", "Admin");
  await completeOnboarding(page);
  await page.route("**/rpc/me", asAdmin);
  await page.route("**/rpc/bootstrap", asAdmin);
  let saved: McpDefaultOAuthClients = { clients: [], fromEnvironment: true };
  const saves: unknown[] = [];
  // The page's other block reads as an admin too; with nothing to set it shows nothing.
  await page.route(/\/rpc\/models\/deployment\/get(\?|$)/, (route) =>
    route.fulfill({
      json: { json: { provider: null, modelId: null, keySaved: false, providers: [] } },
    }),
  );
  await page.route(/\/rpc\/mcp\/defaultClients\/get(\?|$)/, (route) =>
    route.fulfill({ json: { json: saved } }),
  );
  await page.route(/\/rpc\/mcp\/defaultClients\/save(\?|$)/, async (route) => {
    const input = (route.request().postDataJSON() as { json: Record<string, unknown> }).json;
    saves.push(input);
    saved = {
      clients: [
        {
          issuer: "https://auth.example.test/",
          clientId: "fake-client",
          secretSaved: true,
          servers: ["https://mcp.example.test"],
          scope: null,
          authorizationParams: null,
        },
      ],
      fromEnvironment: false,
    };
    await route.fulfill({ json: { json: saved } });
  });
  await page.goto("/admin/defaults");
  const block = page.getByTestId("mcp-default-clients");
  await expect(block.getByRole("heading", { name: "MCP OAuth clients" })).toBeVisible();
  await block.getByRole("button", { name: "Add client" }).click();
  await block.getByLabel("Authorization server").fill("https://auth.example.test");
  await block.getByLabel("MCP servers that use it").fill("https://mcp.example.test/mcp");
  await block.getByLabel("Client ID").fill("fake-client");
  await block.getByLabel("Client secret (optional)").fill("fake-client-secret");
  await captureScreenshot(page, testInfo, "mcp-default-clients-form");
  await block.getByRole("button", { name: "Save", exact: true }).click();
  await expect
    .poll(() => saves)
    .toEqual([
      {
        issuer: "https://auth.example.test",
        clientId: "fake-client",
        clientSecret: "fake-client-secret",
        servers: ["https://mcp.example.test/mcp"],
        scope: "",
        authorizationParams: "",
      },
    ]);
  await expect(block.getByText("auth.example.test")).toBeVisible();
  await expect(block.getByRole("button", { name: "Add client" })).toBeVisible();
  await captureScreenshot(page, testInfo, "mcp-default-clients");
  // Editing opens the saved client; its secret never comes back, only that one is saved.
  await block.getByRole("button", { name: "Edit client for auth.example.test" }).click();
  await expect(block.getByLabel("Client ID")).toHaveValue("fake-client");
  await expect(block.getByLabel("Authorization server")).toHaveAttribute("readonly", "");
  await expect(block.getByLabel("Client secret (optional)")).toHaveValue("");
  await expect(block.getByLabel("Client secret (optional)")).toHaveAttribute(
    "placeholder",
    "Saved",
  );
});
