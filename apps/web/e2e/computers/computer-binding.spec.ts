import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { createDb, runAsSystem } from "@rakazo/db";
import {
  captureScreenshot,
  completeOnboarding,
  openUserSettings,
  signup,
} from "../helpers/helpers";

test("settings identifies the computer bound to bots among two connected computers and renames one", async ({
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
    await computers.getByRole("button", { name: "Rename Desk PC" }).click();
    await computers.getByRole("textbox", { name: "Name" }).fill("Studio Mac");
    await captureScreenshot(page, testInfo, "computer-rename");
    await computers.getByRole("button", { name: "Save" }).click();
    await expect(computers.getByText("Studio Mac").locator("..")).toHaveText("Studio MacConnected");
    await computers.getByRole("button", { name: "Remove Laptop" }).click();
    await expect(computers.getByText("Studio Mac").locator("..")).toHaveText(
      "Studio MacBound to bots",
    );
    await captureScreenshot(page, testInfo, "computer-binding-after-removal");
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
});
