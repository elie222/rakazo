import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, rpc, signup } from "../helpers/helpers";

test("a finished helper is a task row that opens its task in the side panel", async ({
  page,
}, testInfo) => {
  await signup(page, `subagent-card-${Date.now()}@rakazo.test`, "password12", "Subagent Card");
  await completeOnboarding(page);

  const composer = page.getByPlaceholder(/Message/);
  await composer.fill(
    `delegate to a helper: list three venue ideas, then run python3 -c "import hashlib,pathlib;p=pathlib.Path('notes/venues.md');print(p.name,hashlib.sha256(p.read_bytes()).hexdigest())"`,
  );
  await page.keyboard.press("Enter");

  // The chat shows the helper as one line; its brief and result open beside the chat.
  const row = page.getByTestId("task-thread-row");
  await expect(row).toBeVisible({ timeout: 30_000 });
  await expect(row.getByTestId("task-thread-state")).toHaveText("Ready for review", {
    timeout: 30_000,
  });
  await expect(page.getByTestId("subagent-card")).toHaveCount(0);
  // A finished task waits on the reader's review, so the Tasks button counts it.
  await expect(page.getByTestId("tasks-button")).toHaveAccessibleName("Tasks, 1 needs you");
  await page.mouse.move(1, 1);
  await captureScreenshot(page, testInfo, "task-thread-row");

  await row.click();
  const detail = page.getByTestId("task-thread-detail");
  await expect(detail).toBeVisible();
  await expect(row).toHaveAttribute("aria-pressed", "true");
  await expect(detail.getByTestId("task-thread-body")).toContainText("helper result:");
  await page.mouse.move(1, 1);
  await captureScreenshot(page, testInfo, "task-thread-open");
  await detail.getByRole("button", { name: "All tasks" }).click();
  await expect(page.getByTestId("task-thread-list-item")).toHaveCount(1);
  await page.getByTestId("task-threads-panel").getByRole("button", { name: "Close panel" }).click();
  await expect(page.getByTestId("task-threads-panel")).toBeHidden();

  await page.setViewportSize({ width: 375, height: 812 });
  await expect(row).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
});

test("a background helper's task can be stopped while the chat stays free", async ({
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
  const row = page.getByTestId("task-thread-row");
  await expect(row.getByTestId("task-thread-state")).toHaveText("Working", { timeout: 30_000 });
  await expect(page.getByTestId("tasks-button")).toHaveAccessibleName("Tasks, 1 working");
  await row.click();
  const detail = page.getByTestId("task-thread-detail");
  await expect(detail).toBeVisible();
  await page.mouse.move(1, 1);
  await captureScreenshot(page, testInfo, "background-helper-running");

  await detail.getByRole("button", { name: "More" }).click();
  await page.getByRole("menuitem", { name: "Stop task" }).click();
  // A stopped task leaves the chat and stays open in the panel.
  await expect(detail.getByTestId("task-thread-state")).toHaveText("Stopped", { timeout: 15_000 });
  await expect(page.getByTestId("task-thread-row")).toHaveCount(0);
  await detail.getByRole("button", { name: "More" }).click();
  await expect(page.getByRole("menuitem", { name: "Stop task" })).toHaveCount(0);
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
  await expect(page.getByTestId("task-thread-state")).toHaveText("Ready for review", {
    timeout: 30_000,
  });
  await expect(allow).toBeHidden();
  await page.mouse.move(1, 1);
  await captureScreenshot(page, testInfo, "subagent-approved");
});
