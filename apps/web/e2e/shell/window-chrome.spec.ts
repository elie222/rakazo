import type { Locator } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { captureScreenshot } from "../helpers/helpers";

const fixturePath = "/e2e/fixtures/window-chrome.html";

function headingLayout(heading: Locator) {
  return heading.evaluate((element) => {
    const row = element.parentElement!;
    const headingX = element.getBoundingClientRect().left;
    const contentX =
      row.getBoundingClientRect().left + Number.parseFloat(getComputedStyle(row).paddingLeft);
    return { headingX, leadingGap: headingX - contentX };
  });
}

for (const [platform, nativeWindowFrame, controls] of [
  ["win32", true, false],
  ["win32", false, true],
  ["linux", true, false],
  ["linux", false, true],
  ["darwin", false, false],
] as const) {
  const title = nativeWindowFrame
    ? `${platform} native frame matches the Web header layout`
    : `window controls: ${platform}, native frame ${nativeWindowFrame}`;

  test(title, async ({ page }, testInfo) => {
    const header = page.locator("header");
    const heading = header.getByRole("heading", { name: "Chats" });
    const spacer = header.locator('[aria-hidden="true"]');
    const webLayout = nativeWindowFrame
      ? await test.step("Web baseline without a desktop bridge", async () => {
          await page.goto(fixturePath);
          await expect(heading).toBeVisible();
          expect(await page.evaluate(() => window.rakazoDesktop)).toBeUndefined();
          await expect(header.getByRole("button")).toHaveCount(0);
          await expect(spacer).toHaveCount(0);
          const layout = await headingLayout(heading);
          expect(layout.leadingGap).toBe(0);
          if (platform === "win32") await captureScreenshot(page, testInfo, "window-chrome-web");
          return layout;
        })
      : undefined;

    await page.addInitScript(
      ({ platform, nativeWindowFrame }) => {
        Object.defineProperty(window, "rakazoDesktop", {
          value: {
            platform,
            nativeWindowFrame,
            window: {
              close: async () => {},
              minimize: async () => {},
              toggleMaximize: async () => {},
              state: async () => ({ minimized: false, maximized: false, fullScreen: false }),
            },
          },
        });
      },
      { platform, nativeWindowFrame },
    );
    await page.goto(fixturePath);
    await expect(heading).toBeVisible();
    for (const name of ["Close", "Minimize", "Fullscreen"]) {
      await expect(header.getByRole("button", { name, exact: true })).toHaveCount(controls ? 1 : 0);
    }
    if (platform === "darwin") {
      await expect(spacer).toHaveCount(1);
      await expect(spacer).toHaveCSS("width", "72px");
    } else {
      await expect(spacer).toHaveCount(0);
    }
    if (webLayout) {
      await test.step(`${platform} native frame matches the Web heading bounds`, async () => {
        expect(await page.evaluate(() => window.rakazoDesktop?.nativeWindowFrame)).toBe(true);
        const nativeLayout = await headingLayout(heading);
        expect(nativeLayout.leadingGap).toBe(0);
        expect(nativeLayout.headingX).toBe(webLayout.headingX);
      });
    }
    await captureScreenshot(page, testInfo, `window-chrome-${platform}-${nativeWindowFrame}`);
  });
}
