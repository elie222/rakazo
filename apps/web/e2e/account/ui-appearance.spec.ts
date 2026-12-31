import { expect, test } from "@playwright/test";
import { completeOnboarding, openUserSettings, rpc, signup } from "../helpers/helpers";

test("sidebar list fades above the transparent footer and keeps the last row reachable", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await signup(page, `footer-scroll-${Date.now()}@rakazo.test`, "password12", "Demo User");
  await completeOnboarding(page);
  for (let index = 0; index < 20; index++) {
    await rpc(page, "bots/create", {
      name: `Demo chat ${index}`,
      description: "",
      notifyOnFinish: true,
      computerMode: "team",
    });
  }
  await page.reload();
  const sidebar = page.getByTestId("bots-sidebar");
  const footer = page.getByTestId("sidebar-footer");
  const list = sidebar.locator(".rk-scroll").first();
  const lastRow = list.getByRole("button", { name: /^Demo chat 19/ }).first();
  await expect(lastRow).toHaveCount(1);
  for (const theme of ["light", "dark"]) {
    await page.evaluate((theme) => localStorage.setItem("rakazo.uiAppearance", theme), theme);
    await page.reload();
    await expect(lastRow).toHaveCount(1);
    await expect(footer).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(footer).toHaveCSS("background-image", "none");
    await list.evaluate((el) => (el.scrollTop = (el.scrollHeight - el.clientHeight) / 2));
    await expect
      .poll(() =>
        list.evaluate((el) => parseFloat(getComputedStyle(el).getPropertyValue("--scroll-fade-b"))),
      )
      .toBeGreaterThan(20);
    const listBox = await list.boundingBox();
    const avatarBox = await page.getByTestId("user-menu-trigger").boundingBox();
    expect(listBox!.y + listBox!.height).toBeLessThan(avatarBox!.y);
    // Disabling animations fast-forwards the scroll timeline and removes its fade.
    const screenshotPath = testInfo.outputPath(`sidebar-footer-scrolled-${theme}.png`);
    await page.screenshot({ path: screenshotPath, animations: "allow" });
    await testInfo.attach(`sidebar-footer-scrolled-${theme}`, {
      contentType: "image/png",
      path: screenshotPath,
    });
    await list.evaluate((el) => (el.scrollTop = el.scrollHeight));
    await expect
      .poll(() =>
        list.evaluate((el) => parseFloat(getComputedStyle(el).getPropertyValue("--scroll-fade-b"))),
      )
      .toBe(0);
    await lastRow.focus();
    await expect(lastRow).toBeFocused();
    await expect(lastRow).toBeInViewport();
    const rowBox = await lastRow.boundingBox();
    expect(rowBox!.y + rowBox!.height).toBeLessThan(avatarBox!.y);
  }
});

test("switching built-in themes updates colors and corner radius and persists across reload", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await signup(page, `ui-theme-${Date.now()}@rakazo.test`, "password12", "Demo User");
  await completeOnboarding(page);

  await openUserSettings(page);
  await expect(page.getByTestId("ui-theme-select")).toBeVisible();

  await page.getByTestId("ui-appearance-dark").click();
  await page.getByTestId("ui-theme-paper").click();
  await expect
    .poll(() =>
      page.evaluate(() => ({
        theme: document.documentElement.dataset.uiTheme,
        bg: getComputedStyle(document.documentElement).getPropertyValue("--background").trim(),
        radius: getComputedStyle(document.documentElement).getPropertyValue("--radius").trim(),
      })),
    )
    .toEqual({ theme: "paper", bg: "#141210", radius: "0.875rem" });

  const darkShot = testInfo.outputPath("theme-picker-dark-paper.png");
  await page.screenshot({ path: darkShot });
  await testInfo.attach("theme-picker-dark-paper", {
    contentType: "image/png",
    path: darkShot,
  });

  await page.getByTestId("ui-appearance-light").click();
  await page.getByTestId("ui-theme-nord").click();
  await expect
    .poll(() =>
      page.evaluate(() => ({
        theme: document.documentElement.dataset.uiTheme,
        bg: getComputedStyle(document.documentElement).getPropertyValue("--background").trim(),
        radius: getComputedStyle(document.documentElement).getPropertyValue("--radius").trim(),
      })),
    )
    .toEqual({ theme: "nord", bg: "#f7f9fc", radius: "0.625rem" });

  const lightShot = testInfo.outputPath("theme-picker-light-nord.png");
  await page.screenshot({ path: lightShot });
  await testInfo.attach("theme-picker-light-nord", {
    contentType: "image/png",
    path: lightShot,
  });

  await page.reload();
  await expect
    .poll(() =>
      page.evaluate(() => ({
        appearance: document.documentElement.dataset.theme,
        theme: document.documentElement.dataset.uiTheme,
      })),
    )
    .toEqual({ appearance: "light", theme: "nord" });
});
