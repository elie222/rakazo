import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, signup } from "../helpers/helpers";

test("Point and Ask offers a different shortcut when the default is taken", async ({
  page,
}, testInfo) => {
  await signup(page, `point-${Date.now()}@rakazo.test`, "password12", "Point Tester");
  await completeOnboarding(page);
  await page.route("**/rpc/onboarding/checklist", (route) =>
    route.fulfill({ json: { json: { eligible: false, steps: [] } } }),
  );
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.addInitScript(() => {
    const initial = { shortcut: false, registered: false, tray: true, accelerator: "Alt+Space" };
    Object.defineProperty(window, "rakazoDesktop", {
      value: {
        platform: "darwin",
        window: {
          close: async () => {},
          minimize: async () => {},
          toggleMaximize: async () => {},
          state: async () => ({ minimized: false, maximized: false, fullScreen: false }),
        },
        oauth: { onCallback: () => () => {} },
        update: { state: async () => ({ phase: "idle", currentVersion: "0.1.0" }) },
        pointAskSettings: {
          get: async () => initial,
          setup: async (action: string, accelerator: string) => {
            if (action !== "try" || accelerator !== "Alt+P") return null;
            return { ...initial, shortcut: true, registered: true, accelerator, setup: "intro" };
          },
        },
      },
    });
  });
  await page.reload();
  const offer = page.getByRole("button", { name: /Try it.*Space/ });
  await expect(offer).toBeVisible();
  await captureScreenshot(page, testInfo, "point-ask-sidebar");
  await offer.click();
  const dialog = page.getByRole("dialog", { name: "Point and Ask" });
  const next = dialog.getByRole("button", { name: "Continue" });
  await expect(next).toBeDisabled();
  await dialog.getByRole("button", { name: "Change", exact: true }).click();
  await page.keyboard.press("Alt+p");
  await expect(next).toBeEnabled();
  await expect(offer).toHaveCount(0);
  await captureScreenshot(page, testInfo, "point-ask-intro");
});
