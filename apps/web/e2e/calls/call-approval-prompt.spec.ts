import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, signup } from "../helpers/helpers";
import { say, startCall } from "./call-audio";

test("a caller can review and deny an approval without leaving the call", async ({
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

  await page.setViewportSize({ width: 390, height: 770 });
  await say(page, "show a fetch approval card");
  await expect(call.getByText("https://docs.example.test/page?q=fixture")).toBeVisible({
    timeout: 60_000,
  });
  await finishClip(page);
  await expect(call.getByRole("button", { name: "Allow once", exact: true })).toBeVisible();
  const deny = call.getByRole("button", { name: "Deny", exact: true });
  await expect(deny).toBeVisible();
  await expect(call.getByRole("button", { name: "Hang up" })).toBeInViewport();
  await captureScreenshot(page, testInfo, "call-approval-prompt");
  await deny.click();
  await expect(deny).toHaveCount(0);
  await expect(call).toBeVisible();
});

async function finishClip(page: Page) {
  await page.evaluate(() => (window as unknown as { finishClip(): void }).finishClip());
}
