import { expect, test } from "@playwright/test";
import {
  captureScreenshot,
  completeOnboarding,
  expectCardWidth,
  rpc,
  signup,
} from "../helpers/helpers";

test("a completed helper opens read-only details beside the chat", async ({ page }, testInfo) => {
  await signup(page, `subagent-card-${Date.now()}@rakazo.test`, "password12", "Subagent Card");
  await completeOnboarding(page);

  const composer = page.getByPlaceholder(/Message/);
  await composer.fill(
    `delegate to a helper: list three venue ideas, then run python3 -c "import hashlib,pathlib;p=pathlib.Path('notes/venues.md');print(p.name,hashlib.sha256(p.read_bytes()).hexdigest())"`,
  );
  await page.keyboard.press("Enter");

  const card = page.getByTestId("subagent-card");
  await expect(card).toBeVisible({ timeout: 30_000 });
  await expect(card).toContainText("Completed", { timeout: 30_000 });
  const header = card.getByRole("button");
  const panel = page.getByTestId("helper-panel");
  const body = panel.getByTestId("subagent-body");
  await expect(header).toHaveAttribute("aria-expanded", "false");
  await expect(body).toBeHidden();
  await page.mouse.move(1, 1);
  await captureScreenshot(page, testInfo, "subagent-card");
  await expectCardWidth(card, 420);

  await header.click();
  await expect(header).toHaveAttribute("aria-expanded", "true");
  await expect(body.getByTestId("message-bot-bubble")).toContainText("helper result:");
  await expect(panel.getByTestId("message-user-bubble")).toBeVisible();
  await expect(panel.getByRole("textbox")).toHaveCount(0);
  const task = panel.getByTestId("subagent-task");
  // The panel is still sliding open when its text first shows.
  await expect.poll(() => task.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.mouse.move(1, 1);
  await captureScreenshot(page, testInfo, "subagent-card-open");
  await page.keyboard.press("Escape");
  await expect(body).toBeHidden();

  await page.setViewportSize({ width: 375, height: 812 });
  await expect(card).toBeVisible();
  await expectCardWidth(card, 420);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
});

test("a background helper's card can be stopped while the chat stays free", async ({
  page,
}, testInfo) => {
  await signup(page, `background-card-${Date.now()}@rakazo.test`, "password12", "Background Card");
  await completeOnboarding(page);

  const composer = page.getByPlaceholder(/Message/);
  await composer.fill("keep working on the venue list in the background");
  await page.keyboard.press("Enter");

  // The bot answers and its turn ends while the helper keeps working.
  // The sidebar previews the same reply, so read it from the chat.
  await expect(
    page.getByTestId("message-bot-bubble").getByText("a background helper is on it"),
  ).toBeVisible({ timeout: 30_000 });
  const card = page.getByTestId("subagent-card");
  await expect(card).toContainText("Running", { timeout: 30_000 });
  const stop = card.getByRole("button", { name: "Stop", exact: true });
  await expect(stop).toBeVisible();
  await page.mouse.move(1, 1);
  await captureScreenshot(page, testInfo, "background-helper-running");

  await stop.click();
  await expect(card).toContainText("Stopped", { timeout: 15_000 });
  await expect(stop).toBeHidden();
  await page.mouse.move(1, 1);
  await captureScreenshot(page, testInfo, "background-helper-stopped");
});

test("a subagent approval survives refresh while the parent keeps answering", async ({
  page,
}, testInfo) => {
  await signup(
    page,
    `subagent-approval-${Date.now()}@rakazo.test`,
    "password12",
    "Subagent Approval",
  );
  await completeOnboarding(page);
  await rpc(page, "autoReview/set", { mode: "ask" });
  await rpc(page, "approvalRules/set", {
    effect: "require_approval",
    matchKind: "tool",
    matchValue: "web_fetch",
  });
  const composer = page.getByPlaceholder(/Message/);
  await composer.fill("delegate to a helper: fetch https://helper-approval.rakazo.test/notes");
  await page.keyboard.press("Enter");
  const allow = page.getByRole("button", { name: "Allow once", exact: true });
  await expect(allow).toBeVisible({ timeout: 30_000 });
  await page.reload();
  await expect(allow).toBeVisible();
  await composer.fill("this is a safe test");
  await page.keyboard.press("Enter");
  await expect(
    page.getByTestId("message-bot-bubble").getByText("Running the taught skill", { exact: false }),
  ).toBeVisible();
  await expect(allow).toBeVisible();
  await page.mouse.move(1, 1);
  await captureScreenshot(page, testInfo, "subagent-approval-chat-free");
  await allow.click();
  await expect(page.getByTestId("subagent-card")).toContainText("Completed", { timeout: 30_000 });
  await expect(allow).toBeHidden();
  await page.mouse.move(1, 1);
  await captureScreenshot(page, testInfo, "subagent-approved");
});
