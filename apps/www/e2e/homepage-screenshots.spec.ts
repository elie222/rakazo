import type { Page, TestInfo } from "@playwright/test";
import { test } from "@playwright/test";

// The home page lives in the private marketing pages; this records the pages built here.
test.use({
  userAgent:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
});

// The gallery rejects images taller than 10,000px, so long pages are split into parts.
const MAX_SCREENSHOT_HEIGHT = 9_000;

/** Visual record for the CI screenshot gallery. No content assertions. */
async function captureScreenshot(page: Page, testInfo: TestInfo, name: string) {
  const { width, height } = await page.evaluate(() => ({
    width: document.documentElement.clientWidth,
    height: document.documentElement.scrollHeight,
  }));
  const parts = Math.ceil(height / MAX_SCREENSHOT_HEIGHT);
  for (let part = 0; part < parts; part++) {
    const partName = part === 0 ? name : `${name}-${part + 1}`;
    const screenshotPath = testInfo.outputPath(`${partName}.png`);
    const y = part * MAX_SCREENSHOT_HEIGHT;
    await page.screenshot({
      animations: "disabled",
      caret: "hide",
      fullPage: true,
      scale: "css",
      clip: { x: 0, y, width, height: Math.min(MAX_SCREENSHOT_HEIGHT, height - y) },
      path: screenshotPath,
    });
    await testInfo.attach(partName, { contentType: "image/png", path: screenshotPath });
  }
}

test("public pages screenshots", async ({ page }, testInfo) => {
  await page.goto("/docs/");
  await captureScreenshot(page, testInfo, "01-marketing-docs");
  await page.goto("/changelog/");
  await captureScreenshot(page, testInfo, "02-marketing-changelog");
});

test("plugin pages screenshots", async ({ page }, testInfo) => {
  await page.goto("/plugins/submit/");
  await captureScreenshot(page, testInfo, "07-marketing-plugin-submit");
  await page.goto("/docs/build-a-plugin/");
  await captureScreenshot(page, testInfo, "08-marketing-docs-build-a-plugin");
});
