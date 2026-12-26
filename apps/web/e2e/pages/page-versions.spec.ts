import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, signup } from "../helpers/helpers";

const source = (stop: string) =>
  `const App = () => (
  <Page title="Saturday plan">
    <Text>${stop}</Text>
  </Page>
);
export default App;`;

test("the owner opens an earlier version of a page and restores it", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await signup(page, `page-versions-${Date.now()}@rakazo.test`, "password12", "Planner");
  await completeOnboarding(page);
  const composer = page.getByRole("combobox", { name: /^Message/ });
  const send = async (args: object, reply: string) => {
    await composer.fill(`call save_page with ${JSON.stringify(args)}\nthen say ${reply}`);
    await composer.press("Enter");
    await expect(page.getByTestId("message-bot-bubble").filter({ hasText: reply })).toBeVisible({
      timeout: 30_000,
    });
  };
  await send({ title: "Saturday plan", source: source("Golf at ten") }, "Saved.");
  const card = page.getByTestId("page-card");
  await card.getByRole("button", { name: "Open Saturday plan" }).click();
  const pageId = new URL(page.url()).searchParams.get("page")!;
  // Saved from the composer docked under the open page, which updates in place.
  await send({ pageId, source: source("Hike at ten") }, "Changed.");

  const view = page.getByTestId("page-view");
  const shown = () =>
    page
      .locator('iframe[title="Saturday plan"]')
      .last()
      .contentFrame()
      .locator("iframe#preview")
      .contentFrame();
  await expect(shown().getByText("Hike at ten")).toBeVisible();
  await view.getByRole("button", { name: "Version history" }).click();
  await captureScreenshot(page, testInfo, "page-version-history");
  await page
    .getByRole("listitem")
    .getByRole("button", { name: /Saturday plan/ })
    .click();
  await expect(shown().getByText("Golf at ten")).toBeVisible();
  await captureScreenshot(page, testInfo, "page-earlier-version");

  await page.getByRole("button", { name: "Restore" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Restore" }).click();
  // Back on the open page, whose composer says what happened until the next message.
  const restored = view.getByRole("status").filter({ hasText: /^Restored the .+ version$/ });
  await expect(restored).toBeVisible();
  await expect(shown().getByText("Golf at ten")).toBeVisible();
  await expect(composer).toHaveAttribute("placeholder", "Ask about this page");
  await captureScreenshot(page, testInfo, "page-version-restored");

  await send({ pageId, source: source("Swim at ten") }, "Swapped.");
  await expect(restored).toBeHidden();
  // The bot restoring from the same composer says so there too.
  await send({ pageId, restore: 1 }, "Back.");
  await expect(restored).toBeVisible();
  await expect(shown().getByText("Golf at ten")).toBeVisible();
  await captureScreenshot(page, testInfo, "page-version-bot-restored");

  await view.getByRole("button", { name: "Close page" }).click();
  await card.last().getByRole("button", { name: "Open Saturday plan" }).click();
  await expect(shown().getByText("Golf at ten")).toBeVisible();
  await expect(restored).toBeHidden();

  // Where a phone's width meets longer words, the controls leave Close free.
  await page.evaluate(() => localStorage.setItem("rakazo.uiLocale", "de"));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await view.getByRole("button", { name: "Version history" }).click();
  await page.getByRole("listitem").getByRole("button").first().click();
  await expect(view.getByRole("button", { name: "Wiederherstellen" })).toBeVisible();
  await expect(view.getByRole("button", { name: "PDF herunterladen" })).toBeVisible();
  await captureScreenshot(page, testInfo, "page-earlier-version-narrow-de");
  await view.getByRole("button", { name: "Seite schließen" }).click();
  await expect(view.getByRole("button", { name: "Seite anheften" })).toBeVisible();
});
