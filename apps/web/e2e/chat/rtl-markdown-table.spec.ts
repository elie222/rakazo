import { expect, test } from "@playwright/test";
import { captureScreenshot } from "../helpers/helpers";

test("a bot reply shows right-to-left and left-to-right Markdown tables", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1080, height: 1020 });
  await page.goto("/e2e/fixtures/gallery.html?embed&scenario=rtl-tables");

  const bubble = page.getByTestId("message-bot-bubble");
  const firstHeader = page.getByRole("columnheader").filter({ hasText: "منبع" });
  const secondHeader = page.getByRole("columnheader").filter({ hasText: "آخرین تاریخ محتوا" });
  const persianTable = bubble.getByRole("table").filter({ has: firstHeader });
  const englishTable = bubble.getByRole("table").filter({
    has: page.getByRole("columnheader").filter({ hasText: "Item" }),
  });

  await expect(persianTable).toHaveAttribute("dir", "rtl");
  await expect(englishTable).toBeVisible();
  await expect(englishTable).not.toHaveAttribute("dir", "rtl");
  await bubble.scrollIntoViewIfNeeded();
  const firstBox = await persianTable.locator(firstHeader).boundingBox();
  const secondBox = await persianTable.locator(secondHeader).boundingBox();
  expect(firstBox!.x).toBeGreaterThan(secondBox!.x);
  await captureScreenshot(page, testInfo, "rtl-markdown-table");

  await page.setViewportSize({ width: 390, height: 844 });
  await bubble.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "rtl-markdown-table-phone");
});
