import { expect, test } from "@playwright/test";
import { captureScreenshot } from "../helpers/helpers";

test("long desktop chats show a right-edge minimap that expands on hover and jumps to turns", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 });

  for (const theme of ["dark", "light"] as const) {
    await page.goto(`/e2e/fixtures/transcript-minimap.html?theme=${theme}`);
    const transcript = page.getByTestId("transcript");
    const minimap = page.getByTestId("transcript-minimap");

    await expect(minimap).toBeVisible();
    await expect(minimap).toHaveAttribute("data-open", "false");
    expect(await transcript.evaluate((node) => node.scrollWidth - node.clientWidth)).toBe(0);

    await captureScreenshot(page, testInfo, `minimap-collapsed-${theme}`);

    await minimap.locator('[data-minimap-tick="user-1"]').hover();
    await expect(minimap).toHaveAttribute("data-open", "true");
    await expect(minimap.locator("[data-minimap-item]")).toHaveCount(8);
    await expect(minimap.getByTestId("transcript-minimap-list")).toHaveCSS("opacity", "1");

    await captureScreenshot(page, testInfo, `minimap-expanded-${theme}`);

    await minimap.locator('[data-minimap-item="user-1"]').click();
    await expect(page.locator('[data-message-id="user-1"]')).toBeInViewport();
    await expect(minimap.locator('[data-minimap-item="user-1"]')).toHaveAttribute(
      "aria-current",
      "location",
    );
  }
});

test("narrow viewports hide the transcript minimap", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/e2e/fixtures/transcript-minimap.html?theme=dark");
  await expect(page.getByTestId("transcript")).toBeVisible();
  await expect(page.getByTestId("transcript-minimap")).toHaveCount(0);
});
