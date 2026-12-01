import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { createDb, runAsSystem } from "@rakazo/db";
import {
  captureScreenshot,
  completeOnboarding,
  openUserSettings,
  signup,
} from "../helpers/helpers";

test("settings identifies the computer bound to bots among two connected computers", async ({
  page,
}, testInfo) => {
  await signup(
    page,
    `computer-binding-${randomUUID()}@rakazo.test`,
    "password12",
    "Computer Settings",
  );
  await completeOnboarding(page);
  const { prisma, pool } = createDb(process.env.DATABASE_URL!);
  try {
    // Real pairing API and database; seeded live connection rows stand in for two desktops.
    // Desk PC connected last, yet Laptop, paired first, stays the one bots use.
    for (const [index, name] of ["Laptop", "Desk PC"].entries()) {
      const response = await page.request.post("/api/devices/pair", {
        data: { name, platform: "linux" },
      });
      expect(response.ok()).toBe(true);
      const { deviceId } = await response.json();
      await runAsSystem("seed connected computers for settings", () =>
        prisma.userDeviceConnection.create({
          data: {
            deviceId,
            connectionId: randomUUID(),
            address: "http://127.0.0.1:1",
            connectedAt: new Date(Date.now() - (1 - index) * 1000),
          },
        }),
      );
    }
    const settings = await openUserSettings(page, "computer");
    const computers = settings.getByTestId("computer-devices");
    await expect(computers.getByText("Bound to bots", { exact: true })).toHaveCount(1);
    await expect(computers.getByText("Laptop").locator("..")).toHaveText("LaptopBound to bots");
    await expect(computers.getByText("Desk PC").locator("..")).toHaveText("Desk PCConnected");
    await computers.scrollIntoViewIfNeeded();
    await captureScreenshot(page, testInfo, "computer-binding-two-connected");
    await computers.getByRole("button", { name: "Remove Laptop" }).click();
    await expect(computers.getByText("Desk PC").locator("..")).toHaveText("Desk PCBound to bots");
    await captureScreenshot(page, testInfo, "computer-binding-after-removal");
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
});

test("a paired desktop can manage app control independently of viewing", async ({
  page,
}, testInfo) => {
  await signup(
    page,
    `computer-grants-${randomUUID()}@rakazo.test`,
    "password12",
    "Computer Settings",
  );
  await completeOnboarding(page);
  // The web CI captures the settings surface. Native confirmation is covered by desktop tests.
  await page.addInitScript(() => {
    let control = false;
    Object.defineProperty(window, "rakazoDesktop", {
      value: {
        platform: "win32",
        oauth: { onCallback: () => () => {} },
        window: { state: async () => ({ minimized: false, maximized: false, fullScreen: false }) },
        device: {
          state: async () => ({ deviceId: "fixture-paired", name: "Desktop", allowed: true }),
          setAllowed: async () => null,
          observeGrant: async () => false,
          shellGrant: async () => false,
          actGrant: async (_id: string, allowed?: boolean) => {
            if (allowed !== undefined) control = allowed;
            return control;
          },
        },
      },
    });
  });
  await page.reload();
  const settings = await openUserSettings(page, "computer");
  const control = settings.getByRole("switch", { name: "Allow app control approved in chat" });
  await expect(control).not.toBeChecked();
  await control.click();
  await expect(control).toBeChecked();
  await expect(
    settings.getByRole("switch", { name: "Allow viewing apps on this computer" }),
  ).not.toBeChecked();
  await expect(
    settings.getByRole("switch", { name: "Allow shell commands approved in chat" }),
  ).not.toBeChecked();
  await captureScreenshot(page, testInfo, "desktop-action-grants");
});
