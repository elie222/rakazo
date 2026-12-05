import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, signup } from "../helpers/helpers";

test("a composer image thumbnail opens a preview that closes on Escape", async ({
  page,
}, testInfo) => {
  await signup(page, `image-preview-${Date.now()}@rakazo.test`, "password12", "Image Viewer");
  await completeOnboarding(page);
  await expect(page.getByRole("combobox", { name: /Message/ })).toBeVisible();

  const png = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 160;
    canvas.height = 120;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Could not create a 2D canvas context");
    context.fillStyle = "#2563eb";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = "#fbbf24";
    context.beginPath();
    context.arc(80, 60, 36, 0, 2 * Math.PI);
    context.fill();
    return canvas.toDataURL("image/png").split(",")[1]!;
  });
  const filename = "blue-and-gold.png";
  await page.locator('input[type="file"]').setInputFiles({
    name: filename,
    mimeType: "image/png",
    buffer: Buffer.from(png, "base64"),
  });

  const preview = page.getByRole("button", { name: `Preview ${filename}`, exact: true });
  const thumbnail = preview.getByRole("img", { name: filename });
  await expect(thumbnail).toBeVisible();
  await expect(thumbnail).toHaveJSProperty("naturalWidth", 160);
  await captureScreenshot(page, testInfo, "composer-image-chip");

  await preview.click();
  const dialog = page.getByRole("dialog", { name: filename, exact: true });
  await expect(dialog).toBeVisible();
  const image = dialog.getByRole("img", { name: filename });
  await expect(image).toBeVisible();
  await expect(image).toHaveJSProperty("naturalWidth", 160);
  await captureScreenshot(page, testInfo, "composer-image-preview");

  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});
