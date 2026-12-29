import { expect, test } from "@playwright/test";
import type { RakazoDesktopPointAskSettings } from "@rakazo/contracts";
import { captureScreenshot, completeOnboarding, signup } from "../helpers/helpers";

type TestWindow = Window & { resumePointSetup?: () => void };

test("Point and Ask resumes shortcut setup without promoting it in the sidebar", async ({
  page,
}, testInfo) => {
  await signup(page, `point-${Date.now()}@rakazo.test`, "password12", "Point Tester");
  await completeOnboarding(page);
  await page.route("**/rpc/onboarding/checklist", (route) =>
    route.fulfill({ json: { json: { eligible: false, steps: [] } } }),
  );
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.addInitScript(() => {
    let saved: RakazoDesktopPointAskSettings = {
      shortcut: false,
      registered: false,
      tray: true,
      accelerator: "Alt+Space",
    };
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
          get: async () => saved,
          onSetup: (listener: () => void) => {
            (window as TestWindow).resumePointSetup = () => {
              saved = { ...saved, shortcut: true, setup: "intro" };
              listener();
            };
            return () => {
              delete (window as TestWindow).resumePointSetup;
            };
          },
          setup: async (action: string, accelerator: string) => {
            if (action === "try" && accelerator === "Alt+P") {
              saved = { ...saved, shortcut: true, registered: true, accelerator, setup: "intro" };
            } else if (action === "continue") {
              saved = {
                ...saved,
                setup: "permissions",
                permissions: { accessibility: false, screen: false },
              };
            } else if (action === "accessibility") {
              saved = { ...saved, permissions: { accessibility: true, screen: false } };
            } else if (action === "finish") {
              saved = { ...saved, setup: "done", permissions: undefined };
            } else return null;
            return saved;
          },
        },
      },
    });
  });
  await page.reload();
  const offer = page.getByRole("button", { name: /Try it.*Space/ });
  await page.waitForFunction(() => !!(window as TestWindow).resumePointSetup);
  await expect(offer).toHaveCount(0);
  await captureScreenshot(page, testInfo, "point-ask-sidebar");
  await page.evaluate(() => (window as TestWindow).resumePointSetup?.());
  const dialog = page.getByRole("dialog", { name: "Point and Ask" });
  const next = dialog.getByRole("button", { name: "Continue" });
  await expect(dialog.getByRole("alert")).toBeVisible();
  await expect(next).toBeDisabled();
  await dialog.getByRole("button", { name: "Change", exact: true }).click();
  await page.keyboard.press("Alt+p");
  await expect(next).toBeEnabled();
  await expect(offer).toHaveCount(0);
  await captureScreenshot(page, testInfo, "point-ask-intro");
  await next.click();
  const access = page.getByRole("dialog", { name: "Accessibility" });
  await expect(access).toBeVisible();
  await captureScreenshot(page, testInfo, "point-ask-accessibility");
  await access.getByRole("button", { name: "Open System Settings" }).click();
  const screen = page.getByRole("dialog", { name: "Screen Recording" });
  await expect(screen).toBeVisible();
  await captureScreenshot(page, testInfo, "point-ask-screen-recording");
  await screen.getByRole("button", { name: "Skip for now" }).click();
  await expect(screen).toHaveCount(0);
});
