import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, signup } from "../helpers/helpers";

test("clicking inside the composer border focuses the message field", async ({
  page,
}, testInfo) => {
  await signup(page, `composer-focus-${Date.now()}@rakazo.test`, "password12", "Composer Tester");
  await completeOnboarding(page);
  const field = page.getByRole("combobox", { name: /^Message/ });
  const bar = page.getByTestId("composer-bar");
  const call = bar.getByTestId("call-button");
  await expect(field).toBeVisible();
  await expect(call).toBeEnabled();
  await field.blur();

  const barBox = await bar.boundingBox();
  const fieldBox = await field.boundingBox();

  if (!barBox || !fieldBox) throw new Error("Composer is not visible");
  const fieldCenterX = fieldBox.x + fieldBox.width / 2;
  await page.mouse.click(fieldCenterX, barBox.y + 4);
  await expect(field).toBeFocused();
  await page.mouse.click(fieldCenterX, barBox.y + barBox.height - 4);
  await expect(field).toBeFocused();

  await field.blur();
  await page.mouse.click(fieldBox.x + fieldBox.width + 4, fieldBox.y + fieldBox.height / 2);
  await expect(field).toBeFocused();
  await captureScreenshot(page, testInfo, "composer-focus");
});
