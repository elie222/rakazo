import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, signup } from "../helpers/helpers";
import { say, startCall } from "./call-audio";

test("a call answers each turn and sends the caller to the screen for an approval", async ({
  page,
}, testInfo) => {
  await signup(page, `call-approval-${Date.now()}@rakazo.test`, "password12", "Call Approval");
  await completeOnboarding(page);
  const call = await startCall(page);

  await say(page, "remember that I like tea");
  await expect(call.getByText("noted — i will keep that in memory.", { exact: true })).toBeVisible({
    timeout: 60_000,
  });
  await finishClip(page);
  await expect(call.getByText("Listening", { exact: true })).toBeVisible();

  await say(page, "show a fetch approval card");
  await expect(call.getByText("Fetch example.test?", { exact: true })).toBeVisible({
    timeout: 60_000,
  });
  await finishClip(page);
  await expect(call.getByText("Approve or deny it on screen.", { exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "call-approval-prompt");
});

async function finishClip(page: Page) {
  await page.evaluate(() => (window as unknown as { finishClip(): void }).finishClip());
}
