import { expect, test } from "@playwright/test";
import { captureScreenshot } from "../helpers/helpers";

// Nothing inside a card may run past its edge.
const overflowing = (elements: Element[]) =>
  elements.filter((element) => element.scrollWidth > element.clientWidth).length;

for (const width of [1280, 375, 320]) {
  const touch = width < 1280;
  test.describe(`${width}px product cards`, () => {
    test.use({
      viewport: { width, height: 900 },
      hasTouch: touch,
      isMobile: touch,
    });
    for (const theme of ["light", "dark"]) {
      test(`displays product cards in ${theme}`, async ({ page }, testInfo) => {
        await page.route("https://images.example.test/**", async (route) =>
          route.fulfill({
            response: await page.request.get(new URL(route.request().url()).pathname),
          }),
        );
        // Phones see the chat alone, without the gallery's scenario list beside it.
        await page.goto(
          `/e2e/fixtures/gallery.html?${touch ? "embed&" : ""}scenario=rich&theme=${theme}`,
        );
        const carousel = page
          .getByRole("list", { name: "Products" })
          .filter({ hasText: "Trail tumbler" });
        const cards = carousel.getByRole("listitem");
        await expect(cards).toHaveCount(7);
        const photo = cards.first().locator("img").first();
        await carousel.scrollIntoViewIfNeeded();
        // Test photos come from no store's image host, so they wait for the reader, at full size.
        const showPhotos = carousel
          .locator("xpath=../..")
          .getByRole("button", { name: "Show photos" });
        await expect(cards.first().locator('img[src*="/products/"]')).toHaveCount(0);
        const heldHeight = (await cards.first().boundingBox())?.height;
        if (width === 1280 && theme === "dark") {
          await showPhotos.evaluate((element) => element.scrollIntoView({ block: "end" }));
          await captureScreenshot(page, testInfo, "products-carousel-held-1280-dark");
        }
        await showPhotos.click();
        await expect(showPhotos).toHaveCount(0);
        await expect(photo).toBeVisible();
        expect((await cards.first().boundingBox())?.height).toBe(heldHeight);
        await expect
          .poll(() => photo.evaluate((image: HTMLImageElement) => image.naturalWidth))
          .toBeGreaterThan(0);
        await expect(cards.first().getByRole("button", { name: "Photo 1 of 3" })).toBeVisible();
        await captureScreenshot(page, testInfo, `products-carousel-${width}-${theme}`);

        // A product whose words are all too long still shows its title first, cut short.
        const long = cards.nth(1);
        await long.evaluate((element) =>
          element.scrollIntoView({ inline: "center", block: "nearest" }),
        );
        expect(await cards.evaluateAll(overflowing)).toBe(0);
        await captureScreenshot(page, testInfo, `products-carousel-long-${width}-${theme}`);

        const block = page.getByTestId("product-cards").filter({ has: carousel });
        const previous = block.getByRole("button", { name: "Previous products" });
        const next = block.getByRole("button", { name: "Next products" });
        await carousel.evaluate((element) => element.scrollTo({ left: 0 }));
        await expect.poll(() => carousel.evaluate((element) => element.scrollLeft)).toBe(0);
        if (width === 1280) {
          await expect(previous).toHaveCount(0);
          await next.click();
          await expect(previous).toBeVisible();
        } else {
          // Touch screens swipe; the arrows are for pointers.
          await expect(next).toBeHidden();
          await carousel.evaluate((element) => element.scrollBy({ left: element.clientWidth }));
        }
        await expect
          .poll(() => carousel.evaluate((element) => element.scrollLeft))
          .toBeGreaterThan(0);
        await captureScreenshot(page, testInfo, `products-carousel-next-${width}-${theme}`);

        // A photo that fails to load leaves the store's letter in its place.
        const broken = cards.last();
        await broken.evaluate((element) =>
          element.scrollIntoView({ inline: "end", block: "nearest" }),
        );
        await expect(broken.locator("img")).toHaveCount(0);
        await captureScreenshot(page, testInfo, `products-carousel-fallback-${width}-${theme}`);
      });
    }
  });
}

test("shows a hotel's class, nightly price and budget fit on its card", async ({
  page,
}, testInfo) => {
  await page.goto("/e2e/fixtures/gallery.html?scenario=rich&theme=dark");
  const carousel = page.getByRole("list", { name: "Products" }).filter({ hasText: "Harbor View" });
  const first = carousel.getByRole("listitem").first();
  await carousel.scrollIntoViewIfNeeded();
  for (const detail of ["4-star hotel", "$189 a night", "Within budget", "★ 4.3"])
    await expect(first).toContainText(detail);
  await captureScreenshot(page, testInfo, "hotel-cards-1280-dark");
});
