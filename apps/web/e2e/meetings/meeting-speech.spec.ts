import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, openBotSettings, signup } from "../helpers/helpers";

test("a bot can speak only in internal meetings after a reload", async ({ page }, testInfo) => {
  // The offline harness has no public media origin. Keep the actual settings reads and writes.
  await page.route("**/rpc/bots/get", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    if (body.json) body.json.meetingVoiceAvailable = true;
    await route.fulfill({ response, json: body });
  });
  await signup(page, `meeting-speech-${Date.now()}@rakazo.test`, "password12", "Meeting Tester");
  await completeOnboarding(page);
  await openBotSettings(page);
  const internal = page.getByRole("switch", { name: "Internal meetings", exact: true });
  const external = page.getByRole("switch", { name: "External meetings", exact: true });
  await expect(internal).toBeVisible();
  await expect(internal).not.toBeChecked();
  await internal.click();
  await expect(internal).toBeChecked();
  await expect(internal).toBeEnabled();

  await page.reload();
  await openBotSettings(page);
  await expect(internal).toBeChecked();
  await expect(external).toBeVisible();
  await expect(external).not.toBeChecked();
  await external.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "bot-settings-meeting-speech");
});
