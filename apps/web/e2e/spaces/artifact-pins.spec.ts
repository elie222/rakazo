import { expect, test } from "@playwright/test";
import {
  activeBotId,
  captureScreenshot,
  completeOnboarding,
  rpc,
  signup,
} from "../helpers/helpers";

test("pins an artifact and filters to pinned files", async ({ page }, testInfo) => {
  await signup(page, `artifact-pins-${Date.now()}@rakazo.test`, "password12", "Artifact Pins");
  await completeOnboarding(page);
  await page.goto("/app");
  await page.waitForURL(/\/app\/(?!artifacts(?:\/|$))[^/]+$/);
  const botId = activeBotId(page);

  const pinnedName = "notes/pinned-plan.md";
  const otherName = "notes/other-notes.md";
  for (const { name, content } of [
    { name: otherName, content: "# Other notes" },
    { name: pinnedName, content: "# Pinned plan" },
  ]) {
    await rpc(page, "artifacts/create", {
      botId,
      name,
      mimeType: "text/markdown",
      contentBase64: Buffer.from(content).toString("base64"),
    });
  }

  await page.goto("/app/artifacts");
  const pinnedFile = page.getByRole("link").filter({ hasText: pinnedName });
  const otherFile = page.getByRole("link").filter({ hasText: otherName });
  await expect(pinnedFile).toBeVisible();
  await expect(otherFile).toBeVisible();

  await pinnedFile.hover();
  await page.getByRole("button", { name: `Actions for ${pinnedName}`, exact: true }).click();
  const pin = page.getByRole("menuitem", { name: "Pin", exact: true });
  await expect(pin).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Delete", exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "artifacts-pin-menu");

  await pin.click();
  const pinnedMark = pinnedFile.getByRole("img", { name: "Pinned", exact: true });
  await expect(pinnedMark).toBeVisible();
  await page.getByRole("combobox", { name: "Filter artifacts" }).click();
  await page.getByRole("option", { name: "Pinned", exact: true }).click();
  await expect(otherFile).toBeHidden();
  await expect(pinnedFile).toBeVisible();
  await expect(pinnedMark).toBeVisible();
  await captureScreenshot(page, testInfo, "artifacts-pinned-filter");
});
