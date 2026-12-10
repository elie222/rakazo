import { expect, test } from "@playwright/test";
import {
  captureScreenshot,
  chooseOption,
  completeOnboarding,
  openBotPanel,
  signup,
} from "./helpers/helpers";

test.use({ colorScheme: "light", viewport: { width: 1280, height: 900 } });

test("a sold-out product card offers a restock notification", async ({ page }, testInfo) => {
  await page.route("https://images.example.test/**", async (route) =>
    route.fulfill({
      response: await page.request.get(new URL(route.request().url()).pathname),
    }),
  );
  await page.goto("/e2e/fixtures/gallery.html?embed&scenario=restock&theme=light");

  const products = page.getByRole("list", { name: "Products" });
  const cards = products.getByRole("listitem");
  await expect(cards).toHaveCount(2);
  const soldOut = cards.filter({ hasText: "Trail tumbler" });
  const inStock = cards.filter({ hasText: "Metro travel mug" });
  await expect(soldOut.getByText("Out of stock", { exact: true })).toBeVisible();
  await expect(soldOut.getByText("Sage / 30 oz", { exact: true })).toBeVisible();
  await expect(soldOut.getByRole("button", { name: "Notify me" })).toBeVisible();
  await expect(inStock).toBeVisible();
  await expect(inStock.getByText("Out of stock", { exact: true })).toHaveCount(0);
  await expect(inStock.getByRole("button", { name: "Notify me" })).toHaveCount(0);

  await page.getByRole("button", { name: "Show photos" }).click();
  for (const card of [soldOut, inStock]) {
    const photo = card.locator('img[src*="/products/"]');
    await expect
      .poll(() => photo.evaluate((image: HTMLImageElement) => image.naturalWidth))
      .toBeGreaterThan(0);
  }
  await captureScreenshot(page, testInfo, "product-card-notify-me");
});

test("a routine can watch for a product variant to restock", async ({ page }, testInfo) => {
  await signup(page, `routine-restock-${Date.now()}@rakazo.test`, "password12", "Routine Restock");
  await completeOnboarding(page);
  await openBotPanel(page);
  await page.getByTestId("routine-create-button").click();

  const editor = page.getByTestId("side-panel");
  await editor.locator("label:has-text('Name') input").fill("Trail tumbler restock");
  await editor
    .locator("label:has-text('Instruction') textarea")
    .fill("Let me know when the sage tumbler is back in stock.");
  await editor.getByRole("button", { name: "Add trigger" }).click();
  await page.getByRole("menuitem", { name: "When something changes" }).click();

  const card = editor.getByTestId("routine-watch-card");
  const kind = card.getByRole("combobox", { name: "What to watch" });
  await chooseOption(kind, "A product restock");
  await expect(kind).toHaveText("A product restock");
  await card.getByRole("textbox", { name: "HTTPS URL" }).fill("https://trail.example.test/cup");
  const variant = card.getByRole("textbox", { name: "Variant (optional)" });
  await variant.fill("Sage / 30 oz");
  await expect(variant).toHaveValue("Sage / 30 oz");
  await captureScreenshot(page, testInfo, "routine-restock-trigger");
});
