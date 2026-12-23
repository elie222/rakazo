import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, signup } from "../helpers/helpers";

// Windows and Linux hide the desktop menu bar, so the account menu carries Quit and stop bots
// there; macOS keeps it in the app menu.
for (const platform of ["win32", "darwin"]) {
  test(`account menu quit and stop bots on ${platform}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1280, height: 860 });
    await signup(page, `quit-stop-${platform}-${Date.now()}@rakazo.test`, "password12", "Quit QA");
    await completeOnboarding(page);
    await page.addInitScript((platform) => {
      Object.defineProperty(window, "rakazoDesktop", {
        value: {
          platform,
          nativeWindowFrame: platform === "win32",
          bots: {
            quitAndStopAvailable: async () => platform !== "darwin",
            quitAndStop: async () => {
              (window as { quitAndStopCalls?: number }).quitAndStopCalls = 1;
            },
          },
          window: {
            close: async () => {},
            minimize: async () => {},
            toggleMaximize: async () => {},
            state: async () => ({ minimized: false, maximized: false, fullScreen: false }),
          },
          oauth: { onCallback: () => () => {} },
          update: { state: async () => ({ phase: "idle", currentVersion: "0.1.0" }) },
        },
      });
    }, platform);
    await page.reload();
    const quit = page.getByRole("button", { name: "Quit and stop bots" });
    const trigger = page.getByTestId("user-menu-trigger");
    // The first opening loads the menu's rows; both captures show the menu once loaded.
    await trigger.click();
    await expect(page.getByRole("button", { name: /^Log out/ })).toBeVisible();
    await trigger.click();
    for (const theme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: theme });
      await trigger.click();
      await expect(page.getByRole("button", { name: /^Log out/ })).toBeVisible();
      if (platform === "darwin") await expect(quit).toHaveCount(0);
      else await expect(quit).toBeVisible();
      await captureScreenshot(
        page,
        testInfo,
        `account-menu-quit-and-stop-bots-${platform}-${theme}`,
      );
      await trigger.click();
    }
    if (platform === "darwin") return;
    await page.getByTestId("user-menu-trigger").click();
    await quit.click();
    await expect(quit).toBeHidden();
    expect(
      await page.evaluate(() => (window as { quitAndStopCalls?: number }).quitAndStopCalls),
    ).toBe(1);
  });
}
