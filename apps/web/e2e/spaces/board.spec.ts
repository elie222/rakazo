import { expect, test } from "@playwright/test";
import { createDb, runAsSystem } from "@rakazo/db";
import {
  captureScreenshot,
  completeOnboarding,
  createNamedBot,
  openUserSettings,
  rpc,
  signup,
} from "../helpers/helpers";

test(
  "board creates, edits, and moves a ticket across its views",
  { tag: "@nightly" },
  async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const stamp = Date.now();
    const title = "Ship the board";
    const description = "Track the kanban launch.";
    await signup(page, `board-${stamp}@rakazo.test`, "password12", "Board QA");
    await completeOnboarding(page);
    await createNamedBot(page, "Planner");
    await createNamedBot(page, "Reviewer");

    await page.getByTestId("user-menu-trigger").click();
    await expect(page.getByRole("button", { name: "Tasks", exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const settings = await openUserSettings(page, "labs");
    const boardLab = settings.getByTestId("lab-board-toggle");
    await expect(boardLab).not.toBeChecked();
    await boardLab.click();
    await expect(boardLab).toBeChecked();
    await expect(boardLab).toBeEnabled();
    await captureScreenshot(page, testInfo, "settings-labs");
    await settings.getByRole("button", { name: "Close user settings" }).click();
    await expect(settings).toBeHidden();

    const rail = page.getByTestId("app-rail");
    await expect(rail.getByRole("link", { name: "Chats" })).toHaveAttribute("aria-current", "page");
    await rail.getByRole("link", { name: "Tasks" }).click();
    await expect(page).toHaveURL(/\/app\/board$/);
    await expect(rail.getByRole("link", { name: "Tasks" })).toHaveAttribute("aria-current", "page");
    await expect(page.getByTestId("board-columns")).toBeVisible();
    await expect(page.getByText("No tasks yet", { exact: true })).toBeVisible();
    const board = page.getByTestId("board-columns");
    expect(await board.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    await expect(page.getByRole("heading", { name: "Won't do", exact: true })).toBeInViewport();
    await page.setViewportSize({ width: 800, height: 900 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    expect(
      await board.evaluate(
        (node) => node.parentElement!.scrollWidth > node.parentElement!.clientWidth,
      ),
    ).toBe(true);
    await page.setViewportSize({ width: 320, height: 900 });
    await expect(page.getByRole("combobox", { name: "Tasks view" })).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole("button", { name: "New task", exact: true })).toBeInViewport({
      ratio: 1,
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await captureScreenshot(page, testInfo, "board-kanban-empty");

    await page.getByRole("button", { name: "New task", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "New task" });
    await dialog.getByLabel("Title").fill(title);
    await dialog.getByLabel("Description").fill(description);
    const owner = dialog.getByLabel("Owner");
    await owner.click();
    const planner = page.getByRole("option", { name: "Planner", exact: true });
    await expect(planner).toHaveCount(1);
    await planner.click();
    await captureScreenshot(page, testInfo, "board-ticket-new");
    await dialog.getByRole("button", { name: "Create", exact: true }).click();

    await expect(dialog).toBeHidden();
    const card = page.locator("[data-testid^='board-card-']").filter({ hasText: title });
    await expect(card).toBeVisible();
    await expect(card).toContainText("Planner");
    await captureScreenshot(page, testInfo, "board-ticket-created");

    await card.click();
    const detail = page.getByRole("dialog", { name: title });
    await expect(detail.getByLabel("Title")).toHaveValue(title);
    await expect(detail.getByTestId("ticket-description")).toHaveValue(description);
    await expect(detail.getByTestId("ticket-comments")).toBeVisible();
    await expect(detail.getByRole("link", { name: "Chat with Planner" })).toBeVisible();
    const save = detail.getByRole("button", { name: "Save", exact: true });
    await expect(save).toBeHidden();
    await detail.getByLabel("Description").fill("A draft");
    await detail.getByLabel("Priority").click();
    await page.getByRole("option", { name: "High", exact: true }).click();
    await expect(detail.getByLabel("Priority")).toHaveText("High");
    await detail.getByLabel("Owner").click();
    await page.getByRole("option", { name: "Reviewer", exact: true }).click();
    await expect(detail.getByRole("link", { name: "Chat with Reviewer" })).toBeVisible();
    await detail.getByLabel("Status").click();
    await page.getByRole("option", { name: "Blocked", exact: true }).click();
    await expect(detail.getByLabel("Status")).toHaveText("Blocked");
    await expect(save).toBeEnabled();
    await expect(detail.getByLabel("Description")).toHaveValue("A draft");
    await detail.getByLabel("Description").fill(description);
    await expect(save).toBeHidden();
    await captureScreenshot(page, testInfo, "board-ticket-detail");
    await page.keyboard.press("Escape");
    await expect(detail).toBeHidden();

    const blocked = board.getByRole("region", { name: "Blocked", exact: true });
    await expect(blocked.locator("[data-testid^='board-card-']")).toContainText(title);
    const done = board.getByRole("region", { name: "Done", exact: true });
    await card.dragTo(done, { targetPosition: { x: 20, y: 60 } });
    await expect(done.locator("[data-testid^='board-card-']")).toContainText(title);
    await expect(card.getByText("High", { exact: true })).toBeVisible();
    await captureScreenshot(page, testInfo, "board-kanban");

    await page.getByRole("combobox", { name: "Tasks view" }).click();
    await page.getByRole("option", { name: "Table", exact: true }).click();
    await expect(page).toHaveURL(/\/app\/board\?view=table$/);
    const row = page.getByRole("row").filter({ hasText: title });
    await expect(row).toContainText("Done");
    await expect(row).toContainText("Reviewer");
    await expect(row).toContainText("High");
    await captureScreenshot(page, testInfo, "board-table");

    await page.reload();
    await expect(row).toContainText("Done");
    await expect(row).toContainText("Reviewer");
    await expect(row).toContainText("High");
    await row.getByRole("button", { name: new RegExp(title) }).click();
    await expect(detail.getByLabel("Description")).toHaveValue(description);
  },
);

test("board hides finished work and can archive and restore a ticket", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signup(page, `board-archive-${Date.now()}@rakazo.test`, "password12", "Board QA");
  await completeOnboarding(page);
  await createNamedBot(page, "Planner");
  const settings = await openUserSettings(page, "labs");
  const boardLab = settings.getByTestId("lab-board-toggle");
  await boardLab.click();
  await expect(boardLab).toBeEnabled();
  await settings.getByRole("button", { name: "Close user settings" }).click();
  await page.getByTestId("app-rail").getByRole("link", { name: "Tasks" }).click();

  const title = "Review daily intake";
  await page.getByRole("button", { name: "New task", exact: true }).click();
  const create = page.getByRole("dialog", { name: "New task" });
  await create.getByLabel("Title").fill(title);
  await create.getByLabel("Owner").click();
  await page.getByRole("option", { name: "Planner", exact: true }).click();
  await create.getByRole("button", { name: "Create", exact: true }).click();
  await expect(create).toBeHidden();

  const board = page.getByTestId("board-columns");
  const card = board.locator("[data-testid^='board-card-']").filter({ hasText: title });
  await card.click();
  const detail = page.getByRole("dialog", { name: title });
  const status = detail.getByLabel("Status");
  await status.click();
  await page.getByRole("option", { name: "Done", exact: true }).click();
  await expect(status).toBeEnabled();
  await page.keyboard.press("Escape");

  const done = board.getByRole("region", { name: "Done", exact: true });
  await expect(done.locator("[data-testid^='board-card-']")).toContainText(title);
  const row = page.getByRole("row").filter({ hasText: title });
  const filter = page.getByRole("combobox", { name: "Filter tasks" });
  await filter.click();
  await page.getByRole("option", { name: "Open tasks", exact: true }).click();
  await expect(done).toHaveCount(0);
  await expect(board.getByRole("region", { name: "Won't do", exact: true })).toHaveCount(0);
  await expect(card).toHaveCount(0);
  await captureScreenshot(page, testInfo, "board-open-tickets");

  await filter.click();
  await page.getByRole("option", { name: "All tasks", exact: true }).click();
  await expect(card).toBeVisible();
  const ref = "RAK-1";
  await expect(card).toContainText(ref);
  const actions = { name: `Actions for ${ref}` };
  await done.getByRole("button", actions).click();
  await captureScreenshot(page, testInfo, "board-archive-action");
  await page.getByRole("menuitem", { name: "Archive task", exact: true }).click();
  await expect(card).toHaveCount(0);

  await filter.click();
  await page.getByRole("option", { name: "Archived", exact: true }).click();
  await expect(row).toContainText("Done");
  await row.getByRole("button", actions).click();
  await captureScreenshot(page, testInfo, "board-archived-tickets");
  await page.getByRole("menuitem", { name: "Restore task", exact: true }).click();
  await expect(row).toHaveCount(0);

  await filter.click();
  await page.getByRole("option", { name: "All tasks", exact: true }).click();
  await expect(done.locator("[data-testid^='board-card-']")).toContainText(title);
  await expect(card).toContainText(ref);
});

test("private suggestions can be edited and accepted, snoozed or dismissed", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signup(page, `suggestions-${Date.now()}@rakazo.test`, "password12", "Suggestions QA");
  await completeOnboarding(page);
  const settings = await openUserSettings(page, "labs");
  const lab = settings.getByTestId("lab-board-toggle");
  await lab.click();
  await expect(lab).toBeEnabled();
  await settings.getByRole("button", { name: "Close user settings" }).click();
  await page.getByTestId("app-rail").getByRole("link", { name: "Tasks" }).click();
  const scope = await rpc<{ userId: string; spaceId: string }>(page, "me", {});
  const bots = await rpc<Array<{ id: string }>>(page, "bots/list", {});
  const botId = bots[0]!.id;
  const { prisma, pool } = createDb(process.env.DATABASE_URL!);
  try {
    await runAsSystem("suggestion UI fixture", async () => {
      await prisma.bot.update({ where: { id: botId }, data: { conversationMode: "private" } });
      await prisma.boardSuggestionPlan.create({
        data: {
          userId: scope.userId,
          spaceId: scope.spaceId,
          botId,
          enabled: true,
          connectionIds: [],
          nextScanAt: new Date("2030-01-01T00:00:00Z"),
        },
      });
      for (const [index, title] of [
        "Review quote",
        "Prepare meeting",
        "Check inventory",
      ].entries()) {
        await prisma.boardSuggestion.create({
          data: {
            userId: scope.userId,
            spaceId: scope.spaceId,
            botId,
            fingerprint: `fixture-${index}`,
            proposal: {
              title,
              description: "Check the linked record.",
              reason: "Needs review",
              kind: "unfinished",
              priority: "normal",
              sourceKey: `fixture:${index}`,
              sourceLabel: "Example source",
              sourceUrl: "https://example.test/source",
            },
            expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
          },
        });
      }
    });
    await page.getByRole("button", { name: "Suggestions", exact: true }).click();
    const review = page.getByRole("article").filter({ hasText: "Review quote" });
    await expect(review).toBeVisible();
    await captureScreenshot(page, testInfo, "board-private-suggestions");
    await review.getByRole("button", { name: "Edit & accept" }).click();
    const edit = page.getByRole("dialog", { name: "Edit suggestion" });
    await edit.getByLabel("Title").fill("Review edited quote");
    await edit.getByRole("button", { name: "Accept task" }).click();
    await expect(review).toBeHidden();
    await page
      .getByRole("article")
      .filter({ hasText: "Prepare meeting" })
      .getByRole("button", { name: "Snooze 1 day" })
      .click();
    await expect(page.getByRole("article").filter({ hasText: "Prepare meeting" })).toBeHidden();
    await page
      .getByRole("article")
      .filter({ hasText: "Check inventory" })
      .getByRole("button", { name: "Dismiss" })
      .click();
    await expect(page.getByText("No suggestions yet")).toBeVisible();
    await page.getByRole("button", { name: "Suggestions", exact: true }).click();
    await expect(page.getByTestId("board-columns").getByText("Review edited quote")).toBeVisible();
    await expect(page.getByTestId("board-columns").getByText("Prepare meeting")).toHaveCount(0);
    await expect(page.getByTestId("board-columns").getByText("Check inventory")).toHaveCount(0);
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
});
