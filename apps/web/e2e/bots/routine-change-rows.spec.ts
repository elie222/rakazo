import { expect, test } from "@playwright/test";
import type { Routine } from "@rakazo/contracts";
import {
  activeBotId,
  captureScreenshot,
  completeOnboarding,
  openBotPanel,
  rpc,
  signup,
} from "../helpers/helpers";

test("routine changes leave one-line rows in the chat", async ({ page }, testInfo) => {
  await signup(page, `routine-rows-${Date.now()}@rakazo.test`, "password12", "Routine rows");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  const rows = page.getByTestId("routine-event-row");

  const routine = await rpc<Routine>(page, "routines/create", {
    botId,
    name: "Morning joke",
    prompt: "Tell a joke. SECRET PROMPT",
    crons: ["0 8 * * *"],
    timezone: "UTC",
    active: true,
  });
  await expect(rows).toHaveText(['Created routine "Morning joke"']);

  await openBotPanel(page);
  const toggle = page.getByRole("switch", { name: "Turn Morning joke on or off" });
  await expect(toggle).toBeChecked();
  await toggle.click();
  await expect(rows.last()).toHaveText('Disabled routine "Morning joke"');
  // A routine read already in flight can briefly show the old state; press what the list settles on.
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(rows.last()).toHaveText('Enabled routine "Morning joke"');

  await rpc(page, "routines/update", { routineId: routine.id, name: "Evening joke" });
  await expect(rows.last()).toHaveText('Updated routine "Evening joke"');

  await rpc(page, "routines/remove", { routineId: routine.id });
  await expect(rows.last()).toHaveText('Deleted routine "Evening joke"');
  await expect(rows).toHaveText([
    'Created routine "Morning joke"',
    'Disabled routine "Morning joke"',
    'Enabled routine "Morning joke"',
    'Updated routine "Evening joke"',
    'Deleted routine "Evening joke"',
  ]);
  // The row names the routine and nothing else.
  await expect(page.getByText("SECRET PROMPT")).toHaveCount(0);

  // A reload shows the same rows from the saved chat.
  await page.reload();
  await expect(rows).toHaveCount(5);
  await captureScreenshot(page, testInfo, "routine-change-rows");
});

test("a webhook routine's row shows its URL and key to the creator", async ({ page }, testInfo) => {
  await signup(page, `routine-key-${Date.now()}@rakazo.test`, "password12", "Routine key");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  const hook = await rpc<{ secret: string; path: string }>(page, "bots/rotateWebhookSecret", {
    botId,
  });
  await rpc(page, "routines/create", {
    botId,
    name: "Deploy check",
    prompt: "Check the deploy.",
    webhookEnabled: true,
    active: true,
    notify: false,
  });
  const row = page.getByTestId("routine-event-row").last();
  await expect(row).toContainText('Created routine "Deploy check"');

  await row.getByRole("button", { name: "Show webhook key" }).click();
  const header = row.getByText(`Authorization: Bearer ${hook.secret}`);
  const confirm = page.getByRole("dialog", { name: "Confirm it's you" });
  await expect(header.or(confirm)).toBeVisible();
  if (await confirm.isVisible()) {
    await confirm.getByLabel("Password", { exact: true }).fill("password12");
    await confirm.getByRole("button", { name: "Continue" }).click();
  }
  await expect(header).toBeVisible();
  await expect(row.getByText(hook.path)).toBeVisible();
  await captureScreenshot(page, testInfo, "routine-webhook-key");

  await row.getByRole("button", { name: "Hide webhook key" }).click();
  await expect(page.getByText(hook.secret)).toHaveCount(0);
});

test("a Git event routine's row shows its Git URL and signing secret to the creator", async ({
  page,
}, testInfo) => {
  await signup(page, `routine-git-key-${Date.now()}@rakazo.test`, "password12", "Routine git key");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  const hook = await rpc<{ secret: string; path: string }>(page, "bots/rotateWebhookSecret", {
    botId,
  });
  await rpc(page, "routines/create", {
    botId,
    name: "Repair main CI failures",
    prompt: "Investigate and fix main CI failures.",
    githubEnabled: true,
    active: true,
    notify: false,
  });
  const row = page.getByTestId("routine-event-row").last();
  await expect(row).toContainText('Created routine "Repair main CI failures"');

  await row.getByRole("button", { name: "Show webhook key" }).click();
  const secret = row.getByText(hook.secret, { exact: true });
  const confirm = page.getByRole("dialog", { name: "Confirm it's you" });
  await expect(secret.or(confirm)).toBeVisible();
  if (await confirm.isVisible()) {
    await confirm.getByLabel("Password", { exact: true }).fill("password12");
    await confirm.getByRole("button", { name: "Continue" }).click();
  }
  await expect(secret).toBeVisible();
  await expect(row.getByText(`/api/v1/bots/${botId}/github`)).toBeVisible();
  await expect(row.getByText(`Authorization: Bearer ${hook.secret}`)).toHaveCount(0);
  await captureScreenshot(page, testInfo, "routine-github-webhook-key");

  await row.getByRole("button", { name: "Hide webhook key" }).click();
  await expect(page.getByText(hook.secret)).toHaveCount(0);
});
