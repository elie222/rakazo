import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, openNewBot, signup } from "../helpers/helpers";

test("the New bot dialog defaults to the current space and offers another space", async ({
  page,
}, testInfo) => {
  await signup(page, `bot-space-selector-${Date.now()}@autobots.test`, "password12", "Bot Creator");
  await completeOnboarding(page);

  const secondSpace = await page.request.post("/rpc/spaces/create", {
    data: { json: { name: "Second space" } },
  });
  await expect(secondSpace).toBeOK();
  await page.reload();
  await expect(page.getByRole("button", { name: "Settings for Second space" })).toBeVisible();

  await openNewBot(page);
  const selector = page.getByTestId("create-bot-space");
  await expect(selector).toBeVisible();
  await expect(selector).toHaveText("Personal");
  await captureScreenshot(page, testInfo, "create-bot-space-selector");

  await selector.click();
  await expect(page.getByRole("option", { name: "Second space", exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "create-bot-space-selector-open");
});
