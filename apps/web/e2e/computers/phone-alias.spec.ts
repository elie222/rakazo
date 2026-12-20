import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import {
  captureScreenshot,
  completeOnboarding,
  openUserSettings,
  signup,
} from "../helpers/helpers";

test("matching phones can be told apart after one is named on the phone", async ({
  page,
}, testInfo) => {
  await signup(page, `phone-alias-${randomUUID()}@rakazo.test`, "password12", "Phone Settings");
  await completeOnboarding(page);
  const pair = async () => {
    const response = await page.request.post("/api/devices/pair", {
      data: { name: "Pixel 9", platform: "android" },
    });
    expect(response.ok()).toBe(true);
    return response.json();
  };
  const work = await pair();
  await pair();
  const settings = await openUserSettings(page, "computer");
  const devices = settings.getByTestId("computer-devices");
  const hint = devices.getByText(/Settings → This phone/);
  await expect(devices.getByText("Pixel 9", { exact: true })).toHaveCount(2);
  await expect(devices.getByRole("button", { name: /Edit alias/ })).toHaveCount(0);
  await expect(hint).toBeVisible();
  await devices.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "paired-phone-matching");

  // Use the paired phone's proof. The open settings list must update without a reload.
  const named = await page.request.post("/rpc/devices/setPhoneAlias", {
    data: {
      json: {
        deviceId: work.deviceId,
        deviceToken: work.token,
        expectedAlias: null,
        alias: "Work",
      },
    },
  });
  expect(named.ok()).toBe(true);
  await expect(devices.getByText("Work", { exact: true })).toBeVisible();
  await expect(hint).toHaveCount(0);
  await devices.getByRole("button", { name: "Edit alias for Pixel 9", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "Pixel 9", exact: true });
  await editor.getByRole("textbox", { name: "Phone alias" }).fill("Personal");
  await editor.getByRole("button", { name: "Save", exact: true }).click();
  const personal = devices.getByRole("button", { name: "Edit alias for Personal (Pixel 9)" });
  await expect(personal).toBeVisible();
  await expect(devices.getByText("Pixel 9", { exact: true })).toHaveCount(2);
  await devices.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "paired-phone-alias");

  await personal.click();
  await page.getByRole("button", { name: "Clear alias" }).click();
  await expect(devices.getByRole("button", { name: "Remove Pixel 9", exact: true })).toBeVisible();
  await devices.getByRole("button", { name: "Remove Work (Pixel 9)" }).click();
  await expect(devices.getByText("Pixel 9", { exact: true })).toHaveCount(1);
  await expect(devices.getByText("Work", { exact: true })).toHaveCount(0);
});
