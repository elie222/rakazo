import { expect, test } from "@playwright/test";
import {
  captureScreenshot,
  completeOnboarding,
  createBotFromPicker,
  openBotPanel,
  openBotSettings,
  openNewBot,
  rpc,
  signup,
} from "../helpers/helpers";

test("bot creation, editing, and deletion persist", async ({ page }, testInfo) => {
  const stamp = Date.now();
  // Installed before the shell starts its roster poll, so the focus check below can hold it.
  await page.clock.install();
  await signup(page, `bot-crud-${stamp}@rakazo.test`, "password12", "Bot CRUD");
  await completeOnboarding(page);
  await page.goto("/app");
  await page.waitForURL(/\/app\/[^/]+$/);

  const botList = page.locator("aside").first();
  await expect(botList.getByRole("button", { name: /^Rakazo/ })).toBeVisible();

  let createFailed = false;
  let resolveCreateAborted!: () => void;
  const createAborted = new Promise<void>((resolve) => {
    resolveCreateAborted = resolve;
  });
  await page.route("**/rpc/bots/create", async (route) => {
    createFailed = true;
    await route.abort("failed");
    resolveCreateAborted();
  });
  await openNewBot(page);
  const dialog = page.getByTestId("create-bot-dialog");
  await dialog.getByPlaceholder("Name your bot").fill("New Bot");
  await dialog.getByRole("button", { name: "Create", exact: true }).click();
  await createAborted;
  await expect(page.getByPlaceholder("Message Rakazo")).toBeVisible();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId("create-bot-error")).toBeVisible();
  expect(createFailed).toBe(true);
  await page.unroute("**/rpc/bots/create");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId("side-panel")).toHaveAttribute("data-panel", "closed");

  let failedPostCreateRefresh = false;
  await page.route("**/rpc/spaces/list", async (route) => {
    if (failedPostCreateRefresh) {
      await route.fallback();
      return;
    }
    failedPostCreateRefresh = true;
    await route.abort("failed");
  });
  await createBotFromPicker(page);
  await expect(page.getByPlaceholder("Message New Bot")).toBeVisible();
  await expect.poll(() => failedPostCreateRefresh).toBe(true);
  await page.unroute("**/rpc/spaces/list");
  await expect(botList.getByRole("button", { name: /^New Bot/ })).toBeVisible();
  await page.waitForURL(/\/app\/[^/]+$/);
  const deletedBotPath = new URL(page.url()).pathname;
  // A focus refresh that no longer knows the current bot redirects away from it; wait for
  // that refresh's roster response, not a fixed delay an overloaded runner can beat. The
  // request wait is armed before the event, so an in-flight overlapping poll cannot match
  // it, and only the response of the matched request releases the wait. That response can
  // arrive before `runFor` returns, so it is read from the request, which also returns one
  // already received. The paused clock fires every pending timer now, so the 3 s poll is not
  // due while the 50 ms focus debounce runs. The poll it fires schedules that same debounce,
  // so its read is run and settled first; the page counts roster reads itself, so a read
  // started inside `runFor` is counted when it returns. A fixed date makes the pause target
  // the clock's current time, so a stalled runner cannot overshoot it.
  await page.evaluate(() => {
    const counted = window as typeof window & { rosterReads?: number };
    counted.rosterReads = 0;
    const original = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!url.includes("/rpc/spaces/list")) return original(input, init);
      counted.rosterReads = (counted.rosterReads ?? 0) + 1;
      try {
        const response = await original(input, init);
        await response
          .clone()
          .arrayBuffer()
          .catch(() => undefined);
        return response;
      } finally {
        counted.rosterReads = (counted.rosterReads ?? 1) - 1;
      }
    };
  });
  const pausedAt = Date.now();
  await page.clock.setFixedTime(pausedAt);
  await page.clock.pauseAt(pausedAt);
  await page.clock.setSystemTime(pausedAt);
  await page.clock.fastForward(3_000);
  await page.clock.runFor(50);
  await expect
    .poll(() =>
      page.evaluate(() => (window as typeof window & { rosterReads?: number }).rosterReads),
    )
    .toBe(0);
  const nextListRequest = page.waitForRequest((request) =>
    request.url().includes("/rpc/spaces/list"),
  );
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.clock.runFor(50);
  const focusResponse = await (await nextListRequest).response();
  expect(focusResponse).not.toBeNull();
  expect(focusResponse?.ok()).toBe(true);
  // The response resolves on headers; the roster applies only once the body has arrived.
  expect(await focusResponse?.finished()).toBeNull();
  await page.clock.resume();
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  expect(new URL(page.url()).pathname).toBe(deletedBotPath);
  await captureScreenshot(page, testInfo, "27-created-bot");

  await openBotSettings(page);
  await expect(page.getByRole("button", { name: "Edit name", exact: true })).toBeVisible();
  async function editName(value: string) {
    await page.getByRole("button", { name: "Edit name", exact: true }).click();
    const input = page.getByRole("textbox", { name: "Name", exact: true });
    await input.fill(value);
    await input.press("Enter");
  }
  const descriptionInput = page.getByRole("textbox", {
    name: "How other bots see it",
    exact: true,
  });
  await editName("Researcher");
  await descriptionInput.fill("Finds reliable sources and turns them into concise briefs.");
  await page.getByTestId("avatar-studio-trigger").click();
  const studio = page.getByTestId("avatar-studio");
  await expect(studio).toBeVisible();
  await expect(studio.getByTestId("avatar-studio-bot-tab")).toBeVisible();
  await studio.getByRole("button", { name: "Amber Gold" }).click();
  await studio.getByRole("button", { name: "Save", exact: true }).click();
  await expect(studio).toBeHidden();
  await expect(botList.getByRole("button", { name: /^Researcher/ })).toBeVisible();
  await expect(page.getByPlaceholder("Message Researcher")).toBeVisible();

  await page.getByRole("button", { name: "Close panel" }).click();
  await openBotSettings(page);
  await expect(page.getByRole("button", { name: "Edit name", exact: true })).toHaveText(
    "Researcher",
  );
  await expect(descriptionInput).toHaveValue(
    "Finds reliable sources and turns them into concise briefs.",
  );
  const settings = page.getByTestId("bot-settings");
  await settings.getByTestId("avatar-studio-trigger").click();
  await expect(studio).toBeVisible();
  await expect(studio.getByRole("button", { name: "Amber Gold" })).toHaveClass(/ring-2/);
  await studio.getByRole("button", { name: "Save", exact: true }).click();
  const modelRow = settings.getByRole("button", { name: /^Model/ });
  const openWork = settings.getByTestId("bot-scratchpad");
  const notifications = settings.getByRole("switch", { name: "Notifications", exact: true });
  // Settings fold away by default; the panel itself shows the profile, computer and routines.
  await page.getByRole("button", { name: "Close panel" }).click();
  await openBotPanel(page);
  await expect(notifications).toHaveCount(0);
  await expect(modelRow).toHaveCount(0);
  await settings.getByRole("button", { name: "More actions", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: "Export", exact: true })).toBeVisible();
  await expect(
    page.getByRole("menuitem", { name: "Clear conversation", exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await openBotSettings(page);
  await expect(notifications).toBeVisible();
  await expect(openWork).toHaveCount(0);
  await expect(modelRow).toBeVisible();
  await expect(settings.getByRole("switch", { name: "Own computer", exact: true })).toBeVisible();
  await expect(
    settings.getByRole("switch", { name: "Manage other bots", exact: true }),
  ).toBeVisible();
  // Rarely changed settings show only once the bot has them changed from the default.
  for (const name of [
    "Read replies aloud",
    "Daily check-ins on unfinished work",
    "Allow cross-space bot communication",
  ])
    await expect(settings.getByRole("switch", { name, exact: true })).toHaveCount(0);
  await expect(settings.getByLabel("Disable a tool")).toHaveCount(0);
  await captureScreenshot(page, testInfo, "bot-settings-sections-advanced");
  await settings
    .getByRole("switch", { name: "Manage other bots", exact: true })
    .scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "bot-settings-manage-other-bots");
  await rpc(page, "scratchpad/create", {
    botId: deletedBotPath.split("/").at(-1),
    title: "Review the launch checklist",
    notes: "Confirm the release date with the team.\n\nCheck the final build before publishing.",
  });
  await page.getByRole("button", { name: "Close panel" }).click();
  await openBotSettings(page);
  await expect(openWork.getByText("Review the launch checklist", { exact: true })).toBeVisible();
  await openWork.getByRole("button", { name: "Add open work" }).click();
  await openWork
    .getByRole("textbox", { name: "New open-work item" })
    .fill("Send the weekly update");
  await openWork.getByRole("button", { name: "Add", exact: true }).click();
  const workRows = openWork.locator(".group");
  await expect(workRows).toHaveCount(2);
  const review = openWork.getByRole("button", { name: "Review the launch checklist" });
  const notes = openWork.getByText("Confirm the release date", { exact: false });
  await expect(notes).toBeHidden();
  await captureScreenshot(page, testInfo, "open-work-compact");
  await review.click();
  await expect(notes).toBeVisible();
  await openWork.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "open-work-expanded");
  await review.click();
  await expect(notes).toBeHidden();
  // Long open work can fold behind its heading, which keeps a count, so Settings stays in reach.
  const openWorkToggle = openWork.getByRole("button", { name: /^Open work/ });
  await openWorkToggle.click();
  await expect(openWorkToggle).toHaveAttribute("aria-expanded", "false");
  await expect(openWorkToggle).toHaveText("Open work2");
  await expect(workRows.first()).toBeHidden();
  // Nothing of the list's box stays on screen while folded.
  await expect(openWork.locator(":scope > [data-slot=collapsible-content] > div")).toBeHidden();
  await captureScreenshot(page, testInfo, "open-work-folded");
  await openWorkToggle.click();
  await expect(workRows.first()).toBeVisible();
  await openWork.getByRole("button", { name: "Add open work" }).click();
  const workDraft = openWork.getByRole("textbox", { name: "New open-work item" });
  await workDraft.fill("Retained draft");
  for (let index = 0; index < 2; index += 1) {
    await workRows.first().hover();
    await workRows.first().getByRole("button", { name: "Remove" }).click();
  }
  await expect(workRows).toHaveCount(0);
  await expect(workDraft).toHaveValue("Retained draft");
  await captureScreenshot(page, testInfo, "open-work-empty-list-draft");
  await openWork.getByRole("button", { name: "Add", exact: true }).click();
  await expect(openWork.getByText("Retained draft", { exact: true })).toBeVisible();
  await workRows.first().hover();
  await workRows.first().getByRole("button", { name: "Remove" }).click();
  await expect(openWork).toHaveCount(0);
  // A bot that already has a tool turned off shows its tools, to turn it back on.
  await rpc(page, "bots/update", {
    botId: deletedBotPath.split("/").at(-1),
    disabledBuiltinTools: ["web_search"],
  });
  await page.reload();
  await openBotSettings(page);
  await expect(settings.getByRole("button", { name: "Enable Web search" })).toBeVisible();
  await captureScreenshot(page, testInfo, "27c-disabled-builtin-tools");
  await expect(modelRow).toBeVisible();
  await captureScreenshot(page, testInfo, "27a-bot-settings-model");
  await openBotPanel(page);
  const sidePanel = page.getByTestId("side-panel");
  await expect(sidePanel).toHaveAttribute("data-panel", "settings");
  // Overlay may flash during boot or never appear (already ready/asleep/stopped). Assert panel
  // chrome, then wait until any overlay has cleared — avoid Locator.or() strict-mode multi-hits.
  const bootOverlay = page.getByText(/Booting up .* computer/);
  await expect(sidePanel.getByTestId("computer-preview")).toBeVisible();
  await expect(bootOverlay).toBeHidden();
  await expect(sidePanel.getByText("Teach a task")).toHaveCount(0);
  await expect(sidePanel.getByTestId("teach-start-button")).toHaveCount(0);
  await expect(sidePanel.getByRole("button", { name: "Restore last save" })).toHaveCount(0);
  await expect(sidePanel.getByRole("button", { name: "Take control" })).toHaveCount(0);
  await captureScreenshot(page, testInfo, "27b-computer-panel");

  await editName("Atlas");
  await openBotSettings(page);
  await descriptionInput.fill("Builds durable, source-backed research briefs.");
  // Saves queue up, so this one can still be waiting behind the name; reloading would drop it.
  const descriptionSaved = page.waitForResponse(
    (response) =>
      response.url().includes("/rpc/bots/update") &&
      Boolean(response.request().postData()?.includes("source-backed")) &&
      response.ok(),
  );
  await descriptionInput.blur();
  await descriptionSaved;
  await expect(botList.getByRole("button", { name: /^Atlas/ })).toBeVisible();
  await expect(page.getByPlaceholder("Message Atlas")).toBeVisible();
  await captureScreenshot(page, testInfo, "28-edited-bot-profile");

  await page.reload();
  await expect(botList.getByRole("button", { name: /^Atlas/ })).toBeVisible();
  await expect(page.getByPlaceholder("Message Atlas")).toBeVisible();
  await openBotSettings(page);
  await expect(page.getByRole("button", { name: "Edit name", exact: true })).toHaveText("Atlas");
  await expect(descriptionInput).toHaveValue("Builds durable, source-backed research briefs.");
  await captureScreenshot(page, testInfo, "29-reloaded-bot-profile");

  // Long instructions scroll inside their box instead of stretching the narrow panel.
  const instructionsInput = settings.getByRole("textbox", { name: "Instructions", exact: true });
  await instructionsInput.fill(
    Array.from(
      { length: 80 },
      (_, index) => `${index + 1}. Cite a primary source for every claim.`,
    ).join("\n"),
  );
  const instructionsSaved = page.waitForResponse(
    (response) => response.url().includes("/rpc/bots/update") && response.ok(),
  );
  await instructionsInput.blur();
  await instructionsSaved;
  await expect(instructionsInput).toBeEnabled();
  const scrollsInside = await instructionsInput.evaluate(
    (field) => field.scrollHeight > field.clientHeight,
  );
  expect(scrollsInside).toBe(true);
  await instructionsInput.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "29a-long-bot-instructions");

  // Wrap in the narrow dialog without pushing Delete below the Playwright viewport.
  const longUnbrokenName = "A".repeat(48);
  expect(longUnbrokenName.length).toBe(48);
  await editName(longUnbrokenName);
  const longNameBot = botList.getByRole("button", {
    name: new RegExp(`^${longUnbrokenName}`),
  });
  await expect(longNameBot).toBeVisible();
  await expect(page.getByPlaceholder(`Message ${longUnbrokenName}`)).toBeVisible();

  await longNameBot.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Delete" }).click();
  const deleteDialog = page.getByRole("alertdialog", {
    name: `Delete ${longUnbrokenName}?`,
  });
  await expect(deleteDialog).toBeVisible();
  await captureScreenshot(page, testInfo, "30-delete-bot-confirmation");
  await deleteDialog.getByRole("button", { name: "Delete", exact: true }).click();

  await expect(botList.getByText(longUnbrokenName, { exact: true })).toHaveCount(0);
  await expect(botList.getByRole("button", { name: /^Rakazo/ })).toBeVisible();
  await page.waitForURL((url) => url.pathname !== deletedBotPath);

  await page.goto(deletedBotPath);
  await page.waitForURL((url) => url.pathname !== deletedBotPath);
  await expect(botList.getByText(longUnbrokenName, { exact: true })).toHaveCount(0);
  await expect(botList.getByRole("button", { name: /^Rakazo/ })).toBeVisible();
  await expect(page.getByPlaceholder("Message Rakazo")).toBeVisible();
  await captureScreenshot(page, testInfo, "31-deleted-bot-fallback");
});

test("the sidebar displays a saved photo from its avatar file", async ({ page }, testInfo) => {
  await signup(page, `avatar-file-${Date.now()}@rakazo.test`, "password12", "Avatar File");
  await completeOnboarding(page);
  await page.goto("/app");
  await page.waitForURL(/\/app\/[^/]+$/);
  await openBotSettings(page);
  await page.getByTestId("avatar-studio-trigger").click();
  const studio = page.getByTestId("avatar-studio");
  await studio.getByRole("tab", { name: "Upload", exact: true }).click();
  await studio.locator('input[type="file"]').setInputFiles({
    name: "portrait.png",
    mimeType: "image/png",
    buffer: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgmHMBAAIMAW2+9uddAAAAAElFTkSuQmCC",
      "base64",
    ),
  });
  await expect(studio.locator('img[src^="data:image/"]')).toBeVisible();
  await studio.getByRole("button", { name: "Save", exact: true }).click();
  const portrait = page.locator("aside").first().locator('img[src^="/api/v1/bot-avatars/"]');
  await expect(portrait).toBeVisible();
  await expect(portrait).toHaveJSProperty("naturalWidth", 256);
  await captureScreenshot(page, testInfo, "sidebar-avatar-file");

  const avatarFile = "**/api/v1/bot-avatars/**";
  await page.route(avatarFile, (route) => route.abort("failed"));
  const failedImage = page.waitForEvent("requestfailed", (request) =>
    request.url().includes("/api/v1/bot-avatars/"),
  );
  await page.reload();
  await failedImage;
  const firstBot = page.getByTestId("bots-sidebar").getByRole("button", { name: /^Rakazo/ });
  await expect(firstBot.locator(".rakazo-organic-avatar, .rakazo-logo-avatar")).toBeVisible();
  await expect(portrait).toHaveCount(0);
  await captureScreenshot(page, testInfo, "sidebar-avatar-file-fallback");
});

test("the primary bot starts quiet and changing it never transfers consent", async ({
  page,
}, testInfo) => {
  await signup(page, `primary-${Date.now()}@rakazo.test`, "password12", "Robin");
  await completeOnboarding(page);
  await openBotSettings(page);
  const primary = page.getByRole("switch", { name: "Primary bot", exact: true });
  const suggestions = page.getByRole("switch", { name: "Proactive suggestions" });
  await expect(primary).toBeChecked();
  await expect(suggestions).not.toBeChecked();
  await suggestions.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "primary-bot-settings");
  await suggestions.click();
  await expect(suggestions).toBeChecked();
  const second = await rpc<{ id: string }>(page, "bots/create", {
    name: "Researcher",
    conversationMode: "private",
    description: "",
    notifyOnFinish: true,
  });
  await page.goto(`/app/${second.id}`);
  await expect(page.getByPlaceholder("Message Researcher")).toBeVisible();
  await openBotSettings(page);
  await expect(primary).not.toBeChecked();
  await expect(suggestions).toHaveCount(0);
  await primary.click();
  await expect(primary).toBeChecked();
  await expect(suggestions).not.toBeChecked();
  const bots = await rpc<Array<{ id: string; isPrimary: boolean; proactiveEnabled: boolean }>>(
    page,
    "bots/list",
    {},
  );
  expect(bots.filter((bot) => bot.isPrimary).map((bot) => bot.id)).toEqual([second.id]);
  expect(bots.some((bot) => bot.proactiveEnabled)).toBe(false);
});
