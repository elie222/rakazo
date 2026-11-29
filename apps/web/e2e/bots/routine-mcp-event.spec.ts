import { expect, test } from "@playwright/test";
import {
  captureScreenshot,
  chooseOption,
  completeOnboarding,
  openBotPanel,
  signup,
} from "../helpers/helpers";

test("selects an MCP event in the routine editor", async ({ page }, testInfo) => {
  await signup(page, `routine-mcp-${Date.now()}@rakazo.test`, "password12", "MCP Events");
  await completeOnboarding(page);
  await page.route("**/rpc/routines/mcpEventServers", (route) =>
    route.fulfill({ json: { json: [{ id: "build-server", name: "Build events" }] } }),
  );
  await page.route("**/rpc/routines/mcpEventTypes", (route) =>
    route.fulfill({
      json: {
        json: [
          {
            name: "build.completed",
            title: "Build completed",
            acceptsArguments: true,
            argumentNames: ["project"],
            requiredArguments: ["project"],
          },
        ],
      },
    }),
  );
  await openBotPanel(page);
  await page.getByTestId("routine-create-button").click();
  await page.locator("label:has-text('Name') input").fill("Summarize completed builds");
  await page.getByRole("button", { name: "Add trigger" }).click();
  await page.getByRole("menuitem", { name: "When something changes" }).click();
  await chooseOption(page.getByRole("combobox", { name: "What to watch" }), "An MCP event");
  await chooseOption(page.getByRole("combobox", { name: "MCP server" }), "Build events");
  await chooseOption(page.getByRole("combobox", { name: "Event type" }), "Build completed");
  await page.getByRole("textbox", { name: "Event arguments (JSON)" }).fill('{"project":"example"}');

  await expect(page.getByRole("textbox", { name: "Event arguments (JSON)" })).toHaveValue(
    '{"project":"example"}',
  );
  await expect(page.getByRole("textbox", { name: "Fields to compare (optional)" })).toHaveCount(0);
  await captureScreenshot(page, testInfo, "routine-mcp-event");
});
