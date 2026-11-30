import { expect, test } from "@playwright/test";
import type { McpServer } from "@rakazo/contracts";
import {
  activeBotId,
  captureScreenshot,
  completeOnboarding,
  rpc,
  signup,
} from "../helpers/helpers";

// The E2E server's marketplace MCP fixture, which lists one tool, notes.write.
const MARKETPLACE_FIXTURE_ENDPOINT = "https://marketplace-tools.example.test/mcp";

test("names the connected MCP server and tool on the approval card", async ({ page }, testInfo) => {
  await signup(page, `connector-approval-${Date.now()}@rakazo.test`, "password12", "MCP Approval");
  await completeOnboarding(page);

  const slug = "integration-1a2b3c4d";
  const server = await rpc<McpServer>(page, "mcp/servers/createForBots", {
    config: {
      name: "Acme",
      slug,
      transport: "streamable_http",
      endpoint: MARKETPLACE_FIXTURE_ENDPOINT,
      secret: "fake-marketplace-access",
      enabled: true,
    },
    botIds: [activeBotId(page)],
  });
  expect(server.slug).toBe(slug);
  const checked = await rpc<McpServer>(page, "mcp/servers/test", { id: server.id });
  expect(checked.health).toMatchObject({ status: "ok", toolCount: 1 });

  const prompt = "Write an Acme note";
  await page.getByPlaceholder(/Message/).fill(prompt);
  await page.getByRole("button", { name: "Send", exact: true }).click();

  const transcript = page.getByTestId("transcript");
  await expect(transcript.getByText(prompt, { exact: true })).toBeVisible();
  const card = transcript
    .locator(".bg-card")
    .filter({ has: page.getByRole("button", { name: "Allow once", exact: true }) });
  await expect(card.getByText("Allow Acme: notes write?", { exact: true })).toBeVisible({
    timeout: 60_000,
  });
  await expect(card).not.toContainText(/\bIntegration\b/i);
  await expect(card).not.toContainText(slug);
  await card.scrollIntoViewIfNeeded();
  await expect(card).toBeInViewport({ ratio: 1 });
  await captureScreenshot(page, testInfo, "connector-approval-card");
});
