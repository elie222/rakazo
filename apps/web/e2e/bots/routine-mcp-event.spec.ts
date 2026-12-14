import { expect, test } from "@playwright/test";
import {
  captureScreenshot,
  chooseOption,
  completeOnboarding,
  openBotPanel,
  signup,
} from "../helpers/helpers";

test.use({ timezoneId: "UTC" });

test("selects an MCP event in the routine editor", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await signup(page, `routine-mcp-${Date.now()}@autobots.test`, "password12", "MCP Events");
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
            acceptsArguments: true,
            argumentNames: ["project"],
            requiredArguments: ["project"],
            argumentFields: [{ name: "project", type: "string" }],
          },
        ],
      },
    }),
  );
  await openBotPanel(page);
  await page.getByTestId("routine-create-button").click();
  await page.locator("label:has-text('Name') input").fill("Summarize completed builds");
  await page
    .getByRole("textbox", { name: "Instruction" })
    .fill("Summarize the build status and flag any failures.");
  await page.getByRole("button", { name: "Add trigger" }).click();
  await page.getByRole("menuitem", { name: "When something changes" }).click();
  await chooseOption(page.getByRole("combobox", { name: "What to watch" }), "An MCP event");
  const trigger = page.getByTestId("routine-watch-card");
  await expect(trigger.getByRole("combobox", { name: "Source" })).toBeEnabled();
  await captureScreenshot(page, testInfo, "routine-mcp-source");
  await chooseOption(trigger.getByRole("combobox", { name: "Source" }), "Build events");
  await chooseOption(trigger.getByRole("combobox", { name: "Event" }), "Build completed");
  await trigger.getByRole("textbox", { name: "Project" }).fill("example");
  await expect(trigger.getByRole("textbox", { name: "Event filters (JSON)" })).not.toBeVisible();
  await captureScreenshot(page, testInfo, "routine-mcp-event");

  const help = trigger.getByRole("button", { name: "About MCP events" });
  await help.click();
  await expect(
    page.getByText("This routine checks a connected service", { exact: false }).last(),
  ).toBeVisible();
  await captureScreenshot(page, testInfo, "routine-mcp-help");
  await page.keyboard.press("Escape");

  await trigger.getByRole("button", { name: "Advanced" }).click();
  const json = trigger.getByRole("textbox", { name: "Event filters (JSON)" });
  await expect(json).toHaveValue('{"project":"example"}');
  await json.scrollIntoViewIfNeeded();
  await expect(json).toBeInViewport();
  await captureScreenshot(page, testInfo, "routine-mcp-advanced");
  await trigger.getByRole("button", { name: "Hide trigger settings" }).click();
  await expect(trigger.getByText("Via Build events")).toBeVisible();
  await expect(trigger.getByText("Project: example")).toBeVisible();
  await captureScreenshot(page, testInfo, "routine-mcp-summary");

  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await trigger.getByRole("button", { name: "Edit" }).click();
  await expect(trigger.getByRole("textbox", { name: "Project" })).toHaveValue("example");
  await captureScreenshot(page, testInfo, "routine-mcp-dark");
});
