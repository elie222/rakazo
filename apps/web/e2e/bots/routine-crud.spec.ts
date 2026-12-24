import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type { Bot, Routine } from "@rakazo/contracts";
import {
  activeBotId,
  captureScreenshot,
  chooseOption,
  completeOnboarding,
  openBotPanel,
  refocus,
  rpc,
  signup,
} from "../helpers/helpers";

test("closing an edited new routine asks before discarding changes", async ({ page }, testInfo) => {
  await signup(page, `routine-discard-${Date.now()}@rakazo.test`, "password12", "Routine draft");
  await completeOnboarding(page);
  await openBotPanel(page);
  await page.getByTestId("routine-create-button").click();

  const editor = page.getByTestId("side-panel");
  const name = editor.getByLabel("Name");
  await name.fill("Morning report");
  await editor.getByRole("button", { name: "Close", exact: true }).click();

  const dialog = page.getByRole("alertdialog", { name: "Discard unsaved changes?" });
  const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
  await expect(dialog).toBeVisible();
  await expect(cancel).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Discard", exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "routine-editor-discard-unsaved");

  await cancel.click();
  await expect(dialog).toBeHidden();
  await expect(name).toHaveValue("Morning report");
});

async function addScheduleTrigger(page: Page, freq: string) {
  await page.getByRole("button", { name: "Add trigger" }).click();
  await page.getByRole("menuitem", { name: "On a schedule" }).hover();
  await page.getByRole("menuitem", { name: freq, exact: true }).click();
}

test("a routine row spells out several daily run times", async ({ page }, testInfo) => {
  await signup(page, `routine-times-${Date.now()}@rakazo.test`, "password12", "Routine Times");
  await completeOnboarding(page);
  await rpc<Routine>(page, "routines/create", {
    botId: activeBotId(page),
    name: "Daily report",
    prompt: "Prepare the report.",
    crons: ["0 9,17 * * *"],
    timezone: "UTC",
    active: true,
  });

  await page.reload();
  await openBotPanel(page);
  const row = page.getByRole("button", { name: /Daily report/ });
  await expect(row).toContainText("Every day at 9:00 AM and 5:00 PM");
  await captureScreenshot(page, testInfo, "routine-multiple-daily-times");
});

test("a delayed schedule is visible only while the routine is active", async ({
  page,
}, testInfo) => {
  await signup(page, `routine-delay-${Date.now()}@rakazo.test`, "password12", "Routine delay");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  const routine = await rpc<Routine>(page, "routines/create", {
    botId,
    name: "Morning report",
    prompt: "Prepare the report.",
    crons: ["0 8 * * *"],
    timezone: "UTC",
    active: false,
  });
  let scheduleDelayed = true;
  await page.route("**/rpc/routines/list", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.json = body.json.map((item: Routine) =>
      item.id === routine.id ? { ...item, active: true, scheduleDelayed } : item,
    );
    await route.fulfill({ response, json: body });
  });
  await page.reload();
  await openBotPanel(page);
  // The page's first load lists the routine unrouted, so wait for the routed list to replace it.
  await expect(page.getByRole("switch", { name: "Turn Morning report on or off" })).toBeChecked();
  await page.getByRole("button", { name: /Morning report/ }).click();
  const delay = page.getByRole("status").filter({ hasText: "Schedule delayed" });
  await expect(delay).toBeVisible();
  await captureScreenshot(page, testInfo, "routine-schedule-delayed");
  const name = page.getByLabel("Name");
  await name.fill("Unsaved report name");
  scheduleDelayed = false;
  await refocus(page);
  await expect(delay).toHaveCount(0);
  await expect(name).toHaveValue("Unsaved report name");
  scheduleDelayed = true;
  await refocus(page);
  await expect(delay).toBeVisible();
  await expect(name).toHaveValue("Unsaved report name");
  await page.getByRole("switch", { name: "Active", exact: true }).click();
  await expect(delay).toHaveCount(0);
});

async function saveAndReturn(page: Page, procedure: "routines/create" | "routines/update") {
  const saved = page.waitForResponse(
    (response) => response.url().includes(`/rpc/${procedure}`) && response.ok(),
  );
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const response = await saved;
  await expect(page.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "Back", exact: true }).click();
  return response.request().postDataJSON().json;
}

test("routine editing updates in place, preserves timezone, deletion persists, and model choice saves", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  await signup(page, `routine-crud-${stamp}@rakazo.test`, "password12", "Routine CRUD");
  await completeOnboarding(page);
  const botId = activeBotId(page);

  const created = await rpc<Routine>(page, "routines/create", {
    botId,
    name: "Tokyo check-in",
    prompt: "Send the original update",
    crons: ["0 9 * * *"],
    timezone: "Asia/Tokyo",
    active: true,
    notify: true,
  });
  expect(created.nextRunAt).not.toBeNull();
  expect(localSchedule(created.nextRunAt!, created.timezone)).toMatchObject({ hour: 9, minute: 0 });
  await page.reload();
  await openBotPanel(page);

  await page.getByRole("button", { name: /Tokyo check-in/ }).click();
  await page.getByLabel("Name").fill("Weekday check-in");
  await page.getByLabel("Instruction").fill("Send the revised update");
  await chooseOption(page.getByLabel("How often"), "Weekdays");
  const patch = await saveAndReturn(page, "routines/update");
  for (const column of ["modelProvider", "modelId", "thinkingLevel"])
    expect(patch).not.toHaveProperty(column);

  const updatedButton = page.getByRole("button", { name: /Weekday check-in/ });
  await expect(updatedButton).toHaveCount(1);
  await expect(updatedButton).toContainText("Weekdays at 9:00 AM");
  await expect(page.getByRole("button", { name: /Tokyo check-in/ })).toHaveCount(0);

  const [updated] = await rpc<Routine[]>(page, "routines/list", { botId });
  expect(updated).toMatchObject({
    name: "Weekday check-in",
    prompt: "Send the revised update",
    crons: ["0 9 * * 1-5"],
    timezone: "Asia/Tokyo",
  });
  expect(updated?.nextRunAt).not.toBeNull();
  expect(["Mon", "Tue", "Wed", "Thu", "Fri"]).toContain(
    localSchedule(updated!.nextRunAt!, updated!.timezone).weekday,
  );
  await captureScreenshot(page, testInfo, "routine-weekday-schedule");

  await updatedButton.click();
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  const dialog = page.getByRole("alertdialog", { name: "Delete Weekday check-in?" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByLabel("Name")).toHaveValue("Weekday check-in");

  await page.getByRole("button", { name: "Delete", exact: true }).click();
  const removeResponse = page.waitForResponse(
    (response) => response.url().includes("/rpc/routines/remove") && response.ok(),
  );
  await dialog.getByRole("button", { name: "Delete", exact: true }).click();
  await removeResponse;
  await expect(updatedButton).toHaveCount(0);
  expect(await rpc<Routine[]>(page, "routines/list", { botId })).toEqual([]);

  // A routine runs on the bot's model until another is picked.
  await page.getByTestId("routine-create-button").click();
  await page.getByLabel("Name").fill("Model check");
  await page.getByLabel("Instruction").fill("Check the inbox");
  await addScheduleTrigger(page, "Every day");

  await expect(page.getByRole("combobox", { name: "Model", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Advanced", exact: true }).click();
  const modelSelect = page.getByRole("combobox", { name: "Model", exact: true });
  await expect(modelSelect).toHaveText("Bot's model");
  await captureScreenshot(page, testInfo, "routine-model-picker");

  await page.keyboard.press("Escape");
  expect(await saveAndReturn(page, "routines/create")).toMatchObject({
    modelProvider: null,
    modelId: null,
    thinkingLevel: null,
  });
  const routines = await rpc<Routine[]>(page, "routines/list", { botId });
  expect(routines.find((routine) => routine.name === "Model check")).toMatchObject({
    modelProvider: null,
    modelId: null,
    thinkingLevel: null,
  });
  await rpc(page, "models/connect", {
    provider: "openai-compatible",
    apiKey: "fake-routine-model-key",
    modelId: "llama-3.3-70b",
    baseUrl: "http://127.0.0.1:8090/v1",
    thinkingLevel: "low",
    reasoning: true,
  });
  await page.getByRole("button", { name: /Model check/ }).click();
  await page.getByRole("button", { name: "Advanced", exact: true }).click();
  // The owner of the routine and its bot, with a computer paired, may let its runs use it.
  await page.getByRole("switch", { name: "Use my computer" }).click();
  await captureScreenshot(page, testInfo, "routine-use-my-computer");
  await modelSelect.click();
  // The option reads "llama-3.3-70b (<connection name>)".
  await page.getByRole("option", { name: /^llama-3\.3-70b\b/ }).click();
  await page.keyboard.press("Escape");
  expect(await saveAndReturn(page, "routines/update")).toMatchObject({
    modelProvider: "openai-compatible",
    modelId: "llama-3.3-70b",
    thinkingLevel: null,
    useComputer: true,
  });
  await expect(page.getByRole("button", { name: /Model check/ })).toContainText("llama-3.3-70b");

  await page.getByRole("button", { name: /Model check/ }).click();
  await page.getByLabel("Name").fill("Renamed model check");
  const renamePatch = await saveAndReturn(page, "routines/update");
  for (const column of ["modelProvider", "modelId", "thinkingLevel"])
    expect(renamePatch).not.toHaveProperty(column);

  await page.reload();
  await expect(page.getByPlaceholder("Message Chief")).toBeVisible();
  expect((await rpc<Routine[]>(page, "routines/list", { botId })).map((r) => r.name)).toEqual([
    "Renamed model check",
  ]);
  await expect(updatedButton).toHaveCount(0);
});

test("a routine owner can change delivery and item tracking", async ({ page }, testInfo) => {
  await signup(page, `routine-items-${Date.now()}@rakazo.test`, "password12", "Routine items");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  await page.route("**/rpc/messaging/status", (route) =>
    route.fulfill({
      json: {
        json: {
          enabled: true,
          providers: ["telegram"],
          addresses: {},
          openSignup: false,
          identities: [
            { id: "linked", botId, botName: "Chief", provider: "telegram", address: "example" },
          ],
        },
      },
    }),
  );
  await page.reload();
  const routine = await rpc<Routine>(page, "routines/create", {
    botId,
    name: "Morning digest",
    prompt: "Report new items from the feed.",
    crons: ["0 9 * * *"],
  });
  await openBotPanel(page);
  await page.getByRole("button", { name: /Morning digest/ }).click();
  await page.getByRole("button", { name: "Advanced", exact: true }).click();

  const delivery = page.getByRole("switch", { name: "Also send replies to Telegram" });
  await expect(delivery).toBeChecked();
  await delivery.click();
  const setting = page.getByRole("checkbox", { name: "Remember reported and skipped items" });
  await expect(setting).not.toBeChecked();
  await setting.click();
  await expect(setting).toBeChecked();
  for (const theme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await captureScreenshot(page, testInfo, `routine-remember-items-${theme}`);
  }
  await page.keyboard.press("Escape");
  expect(await saveAndReturn(page, "routines/update")).toMatchObject({
    routineId: routine.id,
    sendToMessagingApp: false,
    rememberItems: true,
  });
  const saved = await rpc<Routine[]>(page, "routines/list", { botId });
  expect(saved.find(({ id }) => id === routine.id)).toMatchObject({
    rememberItems: true,
    sendToMessagingApp: false,
  });
});

test("a routine's end date shows in its row and the editor removes it", async ({
  page,
}, testInfo) => {
  await signup(page, `routine-end-${Date.now()}@rakazo.test`, "password12", "Routine End");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  const endsAt = new Date(Date.now() + 7 * 86_400_000);
  endsAt.setUTCHours(23, 59, 59, 999);
  await rpc<Routine>(page, "routines/create", {
    botId,
    name: "Deal check",
    prompt: "Check the deals",
    crons: ["0 9 * * *"],
    timezone: "UTC",
    active: true,
    notify: true,
    endsAt: endsAt.toISOString(),
  });
  await page.reload();
  await openBotPanel(page);

  const row = page.getByRole("button", { name: /Deal check/ });
  await expect(row).toContainText("until");
  await row.click();
  await expect(page.getByLabel("Ends", { exact: true })).toHaveValue(
    endsAt.toISOString().slice(0, 10),
  );
  await captureScreenshot(page, testInfo, "routine-end-date");

  await page.getByRole("button", { name: "Remove end date", exact: true }).click();
  expect(await saveAndReturn(page, "routines/update")).toMatchObject({ endsAt: null });
  const [saved] = await rpc<Routine[]>(page, "routines/list", { botId });
  expect(saved?.endsAt).toBeNull();
});

test("an email trigger claims the bot's address and saves who can start it", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  await signup(page, `routine-email-${stamp}@rakazo.test`, "password12", "Routine Email");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  await openBotPanel(page);

  await page.getByTestId("routine-create-button").click();
  await page.getByLabel("Name").fill("Inbox triage");
  await page.getByLabel("Instruction").fill("Summarize what I forward.");
  await page.getByRole("button", { name: "Add trigger" }).click();
  await page.getByRole("menuitem", { name: "Email" }).click();

  const name = page.getByRole("textbox", { name: "Email address" });
  await expect(name).not.toHaveValue("");
  await name.fill("postmaster");
  await page.getByRole("button", { name: "Claim" }).click();
  await expect(page.getByRole("alert")).toHaveText("That address isn't available");
  await name.fill(`triage-${stamp}`);
  await page.getByRole("button", { name: "Claim" }).click();
  await expect(page.getByText(`triage-${stamp}@bots.rakazo.test`)).toBeVisible();
  await chooseOption(
    page.getByRole("combobox", { name: "Who can start it" }),
    "Anyone at @rakazo.test",
  );
  await page.getByRole("textbox", { name: "Only when it contains" }).fill("invoice, past due");
  await captureScreenshot(page, testInfo, "routine-email-trigger-condition");

  expect(await saveAndReturn(page, "routines/create")).toMatchObject({
    emailSenders: "domain",
    eventFilters: { email: { contains: ["invoice", "past due"] } },
  });
  await expect(page.getByRole("button", { name: /Inbox triage/ })).toContainText(
    'Email with "invoice" or "past due"',
  );
  await captureScreenshot(page, testInfo, "routine-email-trigger-condition-summary");
  const [saved] = await rpc<Routine[]>(page, "routines/list", { botId });
  expect(saved).toMatchObject({
    name: "Inbox triage",
    crons: [],
    emailSenders: "domain",
    eventFilters: { email: { contains: ["invoice", "past due"] } },
  });
  expect(await rpc(page, "bots/emailAddress", { botId })).toEqual({
    domain: "bots.rakazo.test",
    address: `triage-${stamp}@bots.rakazo.test`,
    allowedRecipients: [],
  });

  if (!saved) throw new Error("The email routine was not saved");
  await rpc<Routine>(page, "routines/update", {
    routineId: saved.id,
    eventFilters: { email: { contains: ["invoice", "past due"], where: { subject: ["billing"] } } },
  });
  await page.reload();
  await openBotPanel(page);
  await page.getByRole("button", { name: /Inbox triage/ }).click();
  const removeCondition = page.getByRole("button", {
    name: 'Remove the condition subject has "billing"',
  });
  await expect(removeCondition).toBeVisible();
  await captureScreenshot(page, testInfo, "routine-email-field-condition");
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await captureScreenshot(page, testInfo, "routine-email-field-condition-dark");
  await removeCondition.click();
  expect(await saveAndReturn(page, "routines/update")).toMatchObject({
    eventFilters: { email: { contains: ["invoice", "past due"] } },
  });
});

test("a successful routine create is not reported as failed when refresh fails", {
  tag: "@nightly",
}, async ({ page }) => {
  const stamp = Date.now();
  await signup(page, `routine-refresh-${stamp}@rakazo.test`, "password12", "Routine Refresh");
  await completeOnboarding(page);
  const botId = activeBotId(page);

  await openBotPanel(page);
  await page.getByTestId("routine-create-button").click();
  await page.getByLabel("Name").fill("Persisted routine");
  await page.getByLabel("Instruction").fill("Run once each morning");
  await addScheduleTrigger(page, "Every day");

  await page.route(
    "**/rpc/routines/list",
    (route) => route.fulfill({ status: 500, body: "refresh failed" }),
    { times: 1 },
  );
  const createResponse = page.waitForResponse(
    (response) => response.url().includes("/rpc/routines/create") && response.ok(),
  );
  const failedRefresh = page.waitForResponse(
    (response) => response.url().includes("/rpc/routines/list") && response.status() === 500,
  );

  await page.getByRole("button", { name: "Save", exact: true }).click();
  await createResponse;
  await failedRefresh;
  await expect(page.getByTestId("side-panel")).toHaveAttribute("data-panel", "routine");
  await expect(page.getByRole("alert")).toHaveCount(0);

  await page.unroute("**/rpc/routines/list");
  const routines = await rpc<Routine[]>(page, "routines/list", { botId });
  expect(routines).toHaveLength(1);
  expect(routines[0]?.name).toBe("Persisted routine");
});

test("switching bots while a routine save is pending does not reopen stale state", {
  tag: "@nightly",
}, async ({ page }) => {
  const stamp = Date.now();
  await signup(page, `routine-switch-${stamp}@rakazo.test`, "password12", "Routine Switch");
  await completeOnboarding(page);
  const firstBotId = activeBotId(page);
  const secondBot = await rpc<Bot>(page, "bots/create", {
    name: "Second",
    description: "",
    instructions: "",
    notifyOnFinish: false,
  });
  await Promise.all([
    rpc<Routine>(page, "routines/create", {
      botId: firstBotId,
      name: "First routine",
      prompt: "First prompt",
      crons: ["0 9 * * *"],
      timezone: "UTC",
      active: true,
      notify: true,
    }),
    rpc<Routine>(page, "routines/create", {
      botId: secondBot.id,
      name: "Second routine",
      prompt: "Second prompt",
      crons: ["0 9 * * *"],
      timezone: "UTC",
      active: true,
      notify: true,
    }),
  ]);
  await page.reload();

  await openBotPanel(page);
  await page.getByRole("button", { name: /First routine/ }).click();
  await page.getByLabel("Name").fill("First routine updated");

  let releaseUpdate!: () => void;
  let sawUpdate!: () => void;
  const updateReleased = new Promise<void>((resolve) => {
    releaseUpdate = resolve;
  });
  const updateIntercepted = new Promise<void>((resolve) => {
    sawUpdate = resolve;
  });
  await page.route(
    "**/rpc/routines/update",
    async (route) => {
      sawUpdate();
      await updateReleased;
      await route.fulfill({ status: 500, body: "save failed" });
    },
    { times: 1 },
  );
  const updateResponse = page.waitForResponse((response) =>
    response.url().includes("/rpc/routines/update"),
  );

  await page.getByRole("button", { name: "Save", exact: true }).click();
  await updateIntercepted;
  await page
    .locator("aside")
    .first()
    .getByRole("button", { name: /^Second/ })
    .click();
  await page.waitForURL(new RegExp(`/app/${secondBot.id}$`));
  await expect(page.getByTestId("side-panel")).toHaveAttribute("data-panel", "closed");

  releaseUpdate();
  await updateResponse;
  await expect(page.getByTestId("side-panel")).toHaveAttribute("data-panel", "closed");
  await expect(page.getByRole("alert")).toHaveCount(0);

  await openBotPanel(page);
  await expect(page.getByRole("button", { name: /Second routine/ })).toHaveCount(1);
  await expect(page.getByRole("button", { name: /First routine/ })).toHaveCount(0);

  let releaseStaleList!: () => void;
  let sawStaleList!: () => void;
  const staleListReleased = new Promise<void>((resolve) => {
    releaseStaleList = resolve;
  });
  const staleListIntercepted = new Promise<void>((resolve) => {
    sawStaleList = resolve;
  });
  await page.route("**/rpc/routines/list", async (route) => {
    if (route.request().postData()?.includes(firstBotId) !== true) {
      await route.continue();
      return;
    }
    sawStaleList();
    await staleListReleased;
    await route.continue();
  });
  const staleListResponse = page.waitForResponse(
    (response) =>
      response.url().includes("/rpc/routines/list") &&
      response.request().postData()?.includes(firstBotId) === true,
  );

  const botList = page.locator("aside").first();
  await botList.getByRole("button", { name: /^Chief/ }).click();
  await staleListIntercepted;
  await botList.getByRole("button", { name: /^Second/ }).click();
  await page.waitForURL(new RegExp(`/app/${secondBot.id}$`));
  releaseStaleList();
  await staleListResponse;
  await page.unroute("**/rpc/routines/list");

  await expect(page.getByRole("button", { name: /Second routine/ })).toHaveCount(1);
  await expect(page.getByRole("button", { name: /First routine/ })).toHaveCount(0);
});

function localSchedule(iso: string, timezone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    weekday: "short",
    hour: "numeric",
    minute: "numeric",
    hour12: false,
  }).formatToParts(new Date(iso));
  const value = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? "";
  return {
    weekday: value("weekday"),
    hour: Number(value("hour")) % 24,
    minute: Number(value("minute")),
  };
}

test("change-trigger screenshot walkthrough", { tag: "@nightly" }, async ({ page }, testInfo) => {
  await page.emulateMedia({ colorScheme: "light" });
  const stamp = Date.now();
  await signup(page, `routine-walkthrough-${stamp}@rakazo.test`, "password12", "Routine Watch");
  await completeOnboarding(page);
  const botId = activeBotId(page);

  await openBotPanel(page);
  await expect(page.getByTestId("routine-create-button")).toBeVisible();
  await expect(page.getByText(/Booting up .* computer/)).toBeHidden();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await captureScreenshot(page, testInfo, "routine-watch-01-routines-list");
  await page.getByTestId("routine-create-button").click();
  await page.getByLabel("Name").fill("Inbox watch");
  await page.getByLabel("Instruction").fill("Summarize what arrived");
  await addScheduleTrigger(page, "Every day");
  await expect(page.getByLabel("How often")).toHaveText("Every day");
  await captureScreenshot(page, testInfo, "routine-watch-02-editor-scheduled");

  await page.getByRole("button", { name: "Add trigger" }).click();
  const watchOption = page.getByRole("menuitem", { name: "When something changes" });
  await expect(watchOption).toBeDisabled();
  await captureScreenshot(page, testInfo, "routine-watch-03-add-trigger-menu");
  await page.keyboard.press("Escape");
  await expect(watchOption).toBeHidden();
  await page.getByRole("button", { name: "Remove schedule", exact: true }).click();
  await page.getByRole("button", { name: "Add trigger" }).click();
  await expect(watchOption).toBeVisible();
  await expect(watchOption).toBeEnabled();
  await captureScreenshot(page, testInfo, "routine-watch-03-add-trigger-menu-enabled");
  await watchOption.click();

  const card = page.getByTestId("routine-watch-card");
  const kind = card.getByRole("combobox", { name: "What to watch" });
  await expect(kind).toHaveText("Files or folders on the computer");
  await expect(card.getByRole("spinbutton", { name: "Check every" })).toHaveValue("15");
  await expect(card.getByRole("textbox", { name: "Files or folders, one per line" })).toBeEmpty();
  await captureScreenshot(page, testInfo, "routine-watch-04-empty-card");
  await kind.click();
  await expect(page.getByRole("option")).toHaveCount(6);
  await captureScreenshot(page, testInfo, "routine-watch-05-kind-menu");
  await page.keyboard.press("Escape");
  await card
    .getByRole("textbox", { name: "Files or folders, one per line" })
    .fill("inbox/\nreports/latest.csv");
  await captureScreenshot(page, testInfo, "routine-watch-06-files");

  await chooseOption(kind, "A command's output");
  await card
    .getByRole("textbox", { name: "Command", exact: true })
    .fill("curl -s https://example.com/status.json");
  await card
    .getByRole("textbox", { name: "Fields to compare (optional)" })
    .fill("status, updatedAt");
  await captureScreenshot(page, testInfo, "routine-watch-07-command");

  await chooseOption(kind, "An integration tool");
  await card.getByRole("textbox", { name: "Tool name", exact: true }).fill("brain_changed");
  await card.getByRole("textbox", { name: "Tool arguments (JSON)" }).fill('{"path":"reports/"}');
  await card
    .getByRole("textbox", { name: "Fields to compare (optional)" })
    .fill("id, modifiedTime");
  await captureScreenshot(page, testInfo, "routine-watch-08-tool");

  await card.getByRole("textbox", { name: "Tool name", exact: true }).fill("");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveText("Pick a tool to check");
  expect(await rpc<Routine[]>(page, "routines/list", { botId })).toEqual([]);
  await page.getByRole("alert").scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "routine-watch-09-validation");

  await chooseOption(kind, "Files or folders on the computer");
  const interval = card.getByRole("spinbutton", { name: "Check every" });
  await expect(interval).toHaveAttribute("min", "5");
  await interval.fill("");
  await interval.pressSequentially("10");
  await expect(interval).toHaveValue("10");
  // A watch replaces schedules, so the schedule menu is unavailable while one exists.
  await page.getByRole("button", { name: "Add trigger" }).click();
  await expect(page.getByRole("menuitem", { name: "On a schedule" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await captureScreenshot(page, testInfo, "routine-watch-trigger");

  expect(await saveAndReturn(page, "routines/create")).toMatchObject({
    crons: [],
    watch: {
      kind: "files",
      paths: ["inbox/", "reports/latest.csv"],
      everyMinutes: 10,
      loud: false,
    },
  });
  await expect(page.getByRole("button", { name: /Inbox watch/ })).toContainText(
    "When something changes",
  );
  const routines = await rpc<Routine[]>(page, "routines/list", { botId });
  expect(routines.find((routine) => routine.name === "Inbox watch")?.watch).toMatchObject({
    kind: "files",
    paths: ["inbox/", "reports/latest.csv"],
  });
  await captureScreenshot(page, testInfo, "routine-watch-10-saved-list");
});

test("an HTTPS change trigger saves and reopens", async ({ page }, testInfo) => {
  await signup(page, `http-watch-${Date.now()}@rakazo.test`, "password12", "Routine Watch");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  await openBotPanel(page);
  await page.getByTestId("routine-create-button").click();
  await page.getByLabel("Name").fill("Status watch");
  await page.getByLabel("Instruction").fill("Report what changed.");
  // Keep this saved watch inactive: no real endpoint is contacted by the offline UI test.
  await page.getByRole("switch", { name: "Active", exact: true }).click();
  await page.getByRole("button", { name: "Add trigger" }).click();
  await page.getByRole("menuitem", { name: "When something changes" }).click();
  const card = page.getByTestId("routine-watch-card");
  await chooseOption(card.getByRole("combobox", { name: "What to watch" }), "A web page");
  await expect(card.getByRole("textbox", { name: "HTTPS URL" })).toBeVisible();
  await captureScreenshot(page, testInfo, "routine-webpage-watch");
  await chooseOption(card.getByRole("combobox", { name: "What to watch" }), "An HTTPS endpoint");
  await card.getByRole("textbox", { name: "HTTPS URL" }).fill("https://example.com/status");
  await card.getByRole("spinbutton", { name: "Check every" }).fill("5");
  const fields = card.getByRole("textbox", { name: "Fields to compare (optional)" });
  await expect(fields).toBeVisible();
  const selectorBox = await card.getByRole("combobox", { name: "What to watch" }).boundingBox();
  const urlBox = await card.getByRole("textbox", { name: "HTTPS URL" }).boundingBox();
  expect(selectorBox?.width).toBe(urlBox?.width);
  expect(selectorBox?.height).toBe(urlBox?.height);
  await captureScreenshot(page, testInfo, "routine-http-watch");
  await fields.fill("id, modifiedTime");
  await card.getByRole("switch", { name: "Report unchanged checks" }).click();
  const help = card.getByRole("button", { name: "About Report unchanged checks" });
  await help.hover();
  const explanation = page
    .getByText("Post a chat message when a check finds no changes. The routine won't run.", {
      exact: true,
    })
    .last();
  await expect(explanation).toBeVisible();
  await captureScreenshot(page, testInfo, "routine-http-watch-help");
  await page.keyboard.press("Escape");
  expect(await saveAndReturn(page, "routines/create")).toMatchObject({
    active: false,
    crons: [],
    watch: {
      kind: "http",
      url: "https://example.com/status",
      everyMinutes: 5,
      track: ["id", "modifiedTime"],
      loud: true,
    },
  });
  const [saved] = await rpc<Routine[]>(page, "routines/list", { botId });
  expect(saved?.watch).toMatchObject({ kind: "http", url: "https://example.com/status" });
  await page.getByRole("button", { name: /Status watch/ }).click();
  await expect(card.getByRole("combobox", { name: "What to watch" })).toHaveText(
    "An HTTPS endpoint",
  );
  await expect(card.getByRole("textbox", { name: "HTTPS URL" })).toHaveValue(
    "https://example.com/status",
  );
  await expect(fields).toBeVisible();
  await expect(fields).toHaveValue("id, modifiedTime");
  await expect(card.getByRole("switch", { name: "Report unchanged checks" })).toBeChecked();
});
