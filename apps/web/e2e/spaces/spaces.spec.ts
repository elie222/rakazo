import { expect, test } from "@playwright/test";
import type { SpaceNavigation } from "@rakazo/contracts";

import {
  captureScreenshot,
  completeOnboarding,
  openNewSpace,
  openUserSettings,
  rpc,
  signup,
} from "../helpers/helpers";

test("a new space starts empty, is renamed in its settings, and is deleted with its bots", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  await signup(page, `spaces-delete-${stamp}@rakazo.test`, "password12", "Space Owner");
  await completeOnboarding(page);

  const sidebar = page.locator("aside").first();
  await openNewSpace(page);
  const dialog = page.getByRole("dialog", { name: "New space" });
  const name = dialog.getByLabel("Name");
  await name.fill("Typo space");
  const windowKeys = await page.evaluateHandle(() => {
    const keys: string[] = [];
    window.addEventListener("keydown", (event) => keys.push(event.key));
    return keys;
  });
  // These synthetic keyboard events exercise the browser event flags; they do not start an OS IME.
  for (const composition of [{ isComposing: true }, { keyCode: 229 }]) {
    await name.dispatchEvent("keydown", { key: "Enter", ...composition });
    await name.dispatchEvent("keydown", { key: "Escape", ...composition });
    expect(await windowKeys.evaluate((keys) => keys.includes("Escape"))).toBe(false);
    await expect(dialog.getByRole("button", { name: "Create space", exact: true })).toBeEnabled();
  }
  await name.press("Enter");

  // The account already has Rakazo, so the new space starts empty with a way to add a bot.
  await page.waitForURL(/\/app/);
  await expect(sidebar.getByText("Typo space", { exact: true })).toBeVisible();
  await expect(
    page.locator("main").getByRole("button", { name: "New bot", exact: true }),
  ).toBeVisible();
  await expect(sidebar.getByRole("button", { name: /^Rakazo/ })).toHaveCount(1);
  await captureScreenshot(page, testInfo, "new-space-empty");
  // One bot of its own, so deleting the space names what goes with it.
  const { spaces } = await rpc<{ spaces: Array<{ id: string; name: string }> }>(
    page,
    "spaces/list",
    {},
  );
  const typo = spaces.find((space) => space.name === "Typo space")!;
  const navigation = await page.request.post("/rpc/spaces/list", {
    headers: { "x-rakazo-space-id": typo.id },
    data: { json: {} },
  });
  const { json } = (await navigation.json()) as { json: SpaceNavigation };
  expect(json.current.id).toBe(typo.id);
  expect(json.spaces.find((space) => space.isDefault)?.bots[0]?.isPrimary).toBe(true);
  const scout = await page.request.post("/rpc/bots/create", {
    headers: { "x-rakazo-space-id": typo.id },
    data: { json: { name: "Scout", description: "", notifyOnFinish: true, computerMode: "team" } },
  });
  expect(scout.ok()).toBe(true);
  await page.reload();
  const occupied = sidebar.locator("[data-sidebar-space]").filter({ hasText: "Typo space" });
  await expect(occupied.getByRole("button", { name: /^Scout/ })).toBeVisible();

  const gear = sidebar.getByRole("button", { name: "Settings for Typo space" });
  await page.mouse.move(1, 1);
  await expect(gear).toHaveCSS("opacity", "0");
  await occupied.getByRole("button", { name: /Collapse Typo space/ }).hover();
  await expect(gear).toHaveCSS("opacity", "1");
  await captureScreenshot(page, testInfo, "sidebar-space-settings-gear");

  // The gear opens the named Space's settings directly, including from the keyboard.
  await page.mouse.move(1, 1);
  await gear.press("Enter");
  const settings = page.getByTestId("user-settings");
  await expect(settings).toHaveAttribute("data-settings-section", "space");
  const spaceName = settings.getByTestId("space-settings").getByLabel("Name");
  await expect(spaceName).toHaveValue("Typo space");
  await spaceName.fill("Temporary");
  await captureScreenshot(page, testInfo, "space-settings-rename");
  await spaceName.press("Enter");
  await expect(settings.getByRole("heading", { name: "Temporary" })).toBeVisible();
  await expect(sidebar.getByText("Temporary", { exact: true })).toBeVisible();
  await expect(sidebar.getByText("Typo space", { exact: true })).toHaveCount(0);

  // The Space follows the account's memory provider until its owner gives it its own.
  const memoryRow = settings.getByTestId("space-setting-memory");
  await expect(memoryRow.getByText("Same as your account")).toBeVisible();
  await memoryRow.getByRole("button", { name: "Customize Memory provider" }).click();
  await expect(memoryRow.getByLabel("Provider", { exact: true })).toBeVisible();
  await memoryRow.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "space-settings-memory-provider");
  await memoryRow.getByRole("button", { name: "Use account settings for Memory provider" }).click();
  await expect(memoryRow.getByText("Same as your account")).toBeVisible();

  // Back leads to Spaces, which lists every Space and explains what one is.
  await settings.getByRole("button", { name: "Back", exact: true }).click();
  await expect(settings).toHaveAttribute("data-settings-section", "spaces");
  await expect(settings.getByTestId("settings-nav-spaces")).toHaveAttribute("aria-current", "page");
  await captureScreenshot(page, testInfo, "settings-spaces");

  // Memory has each Space's shared memory first, then the account's optional memory provider.
  await settings.getByTestId("settings-nav-memory").click();
  const notes = settings.getByTestId("space-memory-documents");
  await expect(notes.getByRole("heading", { name: "Shared memory" })).toBeVisible();
  await expect(notes.getByRole("button", { name: /Temporary/ })).toBeVisible();
  await captureScreenshot(page, testInfo, "settings-memory-spaces");
  const personalSpace = notes.getByRole("button", { name: /Personal/ }).first();
  await personalSpace.click();
  await expect(notes.locator("textarea")).toBeVisible();
  await captureScreenshot(page, testInfo, "settings-memory-note-editor");
  await notes.getByRole("button", { name: "Back", exact: true }).click();
  await expect(notes.locator("textarea")).toHaveCount(0);
  await settings.getByTestId("settings-nav-spaces").click();
  await settings.getByRole("button", { name: "Manage Temporary" }).click();
  await expect(settings).toHaveAttribute("data-settings-section", "space");

  // An occupied space is deleted with its bots after one confirmation naming them.
  await settings.getByRole("button", { name: "Delete space" }).click();
  const deleteSpaceDialog = page.getByRole("alertdialog", {
    name: "Delete Temporary and its 1 bot?",
  });
  await expect(deleteSpaceDialog).toBeVisible();
  await captureScreenshot(page, testInfo, "delete-space-dialog");
  await deleteSpaceDialog.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(sidebar.getByText("Temporary", { exact: true })).toHaveCount(0);
  await expect(page).not.toHaveURL(/\/onboarding/);
  await expect(sidebar.getByRole("button", { name: /^Rakazo/ })).toHaveCount(1);
  await page.reload();
  await expect(sidebar.getByText("Temporary", { exact: true })).toHaveCount(0);

  // A stale onboarding URL recovers without duplicating the bot.
  await page.goto("/onboarding");
  await page.waitForURL(/\/app/);
  await expect(page).not.toHaveURL(/\/onboarding/);
  await expect(sidebar.getByRole("button", { name: /^Rakazo/ })).toHaveCount(1);

  // With one Space left, Spaces still names it, and its members are on its own page.
  await page.goto("/app?settings=spaces");
  const single = page.getByTestId("user-settings");
  await expect(single.getByRole("button", { name: "New private space" })).toBeVisible();
  await expect(single.getByTestId("space-members-settings")).toHaveCount(0);
  await captureScreenshot(page, testInfo, "settings-spaces-single");
  await single.getByRole("button", { name: /^Manage / }).click();
  await expect(single.getByTestId("space-members-settings")).toBeVisible();
  await expect(single.getByTestId("space-setting-overrides")).toHaveCount(0);
});

test("deleting the last bot in a space stays in the app after first use", {
  tag: "@nightly",
}, async ({ page }) => {
  const stamp = Date.now();
  await signup(page, `spaces-empty-${stamp}@rakazo.test`, "password12", "Space Owner");
  await completeOnboarding(page);
  const [firstBot] = await rpc<Array<{ id: string }>>(page, "bots/list", {});
  expect(firstBot).toBeTruthy();
  await rpc(page, "bots/archive", { botId: firstBot!.id });
  await page.reload();
  await expect(page).not.toHaveURL(/\/onboarding/);

  const sidebar = page.locator("aside").first();
  await openNewSpace(page);
  const dialog = page.getByRole("dialog", { name: "New space" });
  await dialog.getByLabel("Name").fill("Side");
  await dialog.getByRole("button", { name: "Create space", exact: true }).click();
  await page.waitForURL(/\/app/);
  await expect(sidebar.getByText("Side", { exact: true })).toBeVisible();

  // Give the new space one bot, then delete it: the app must stay put instead of
  // forcing onboarding again.
  const { spaces } = await rpc<{ spaces: Array<{ id: string; name: string }> }>(
    page,
    "spaces/list",
    {},
  );
  const side = spaces.find((space) => space.name === "Side")!;
  const made = await page.request.post("/rpc/bots/create", {
    headers: { "x-rakazo-space-id": side.id },
    data: { json: { name: "Scout", description: "", notifyOnFinish: true, computerMode: "team" } },
  });
  expect(made.ok()).toBe(true);
  await page.reload();
  const sideBot = sidebar
    .locator("[data-sidebar-space]")
    .filter({ hasText: "Side" })
    .getByRole("button", { name: /^Scout/ });
  await sideBot.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Delete" }).click();
  const deleteDialog = page.getByRole("alertdialog", { name: /Delete Scout/ });
  await expect(deleteDialog).toBeVisible();
  await deleteDialog.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(sideBot).toHaveCount(0);
  await expect(page).not.toHaveURL(/\/onboarding/);
  await page.reload();
  await expect(page).not.toHaveURL(/\/onboarding/);
  await expect(sidebar.getByRole("button", { name: "Open Side" })).toBeVisible();
  await expect(
    page.locator("main").getByRole("button", { name: "New bot", exact: true }),
  ).toBeVisible();

  await sidebar.getByRole("button", { name: "Settings for Side" }).press("Enter");
  await page.getByTestId("space-settings").getByRole("button", { name: "Delete space" }).click();
  await page
    .getByRole("alertdialog", { name: "Delete Side?" })
    .getByRole("button", { name: "Delete", exact: true })
    .click();
  await expect(sidebar.getByText("Side", { exact: true })).toHaveCount(0);
  await sidebar.getByRole("button", { name: /^Archived/ }).click();
  await expect(sidebar.getByText("Rakazo", { exact: true })).toBeVisible();
});

test("deleting every bot leaves an empty space instead of a new Rakazo", async ({ page }) => {
  await signup(page, `spaces-cleared-${Date.now()}@rakazo.test`, "password12", "Space Owner");
  await completeOnboarding(page);
  const [firstBot] = await rpc<Array<{ id: string }>>(page, "bots/list", {});
  expect(firstBot).toBeTruthy();
  await rpc(page, "bots/remove", { botId: firstBot!.id });
  await page.goto("/app");
  await expect(
    page.locator("main").getByRole("button", { name: "New bot", exact: true }),
  ).toBeVisible();
  await expect(page).not.toHaveURL(/\/onboarding/);
  // A stale onboarding URL lands in the same empty space.
  await page.goto("/onboarding");
  await page.waitForURL(/\/app/);
  expect(await rpc<unknown[]>(page, "bots/list", {})).toEqual([]);
});

test("collapsing a Space hides every section and chat in its sidebar group", async ({
  page,
}, testInfo) => {
  await signup(page, `spaces-collapse-${Date.now()}@rakazo.test`, "password12", "Space Owner");
  await completeOnboarding(page);
  const [firstBot] = await rpc<Array<{ id: string }>>(page, "bots/list", {});
  await rpc(page, "botSections/create", { botId: firstBot!.id, name: "Projects" });
  await rpc(page, "bots/create", { name: "Scout", computerMode: "team" });
  await rpc(page, "spaces/create", { name: "Support" });
  const { spaces } = await rpc<{ spaces: Array<{ id: string; name: string; isDefault: boolean }> }>(
    page,
    "spaces/list",
    {},
  );
  const personal = spaces.find((space) => space.isDefault)!;

  await page.reload();
  const sidebar = page.locator("aside").first();
  const space = sidebar.locator(`[data-sidebar-space="${personal.id}"]`);
  const toggle = space.getByRole("button", {
    name: new RegExp(`^(Collapse|Expand) ${personal.name}$`),
  });
  const projects = space.getByRole("button", { name: "Collapse Projects", exact: true });
  const scout = space.getByRole("button", { name: /^Scout/ });
  await expect(projects).toBeVisible();
  await expect(scout).toBeVisible();
  await captureScreenshot(page, testInfo, "sidebar-spaces-and-sections");

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(projects).toBeHidden();
  await expect(scout).toBeHidden();
  await expect(sidebar.getByRole("button", { name: "Open Support", exact: true })).toBeVisible();

  await toggle.click();
  await expect(projects).toBeVisible();
  await expect(scout).toBeVisible();
});

test("spaces can be reordered by drag, keyboard or the context menu and keep that order", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  await signup(page, `space-reorder-${stamp}@rakazo.test`, "password12", "Space Order");
  await completeOnboarding(page);
  const { spaces: before } = await rpc<{ spaces: Array<{ id: string; name: string }> }>(
    page,
    "spaces/list",
    {},
  );
  const personal = before.find((space) => space.name === "Personal")!;
  const second = await rpc<{ id: string }>(page, "spaces/create", { name: "Second space" });
  const third = await rpc<{ id: string }>(page, "spaces/create", { name: "Third space" });
  await page.reload();

  const sidebar = page.locator("aside").first();
  const order = () =>
    sidebar
      .locator("[data-sidebar-space]")
      .evaluateAll((items) => items.map((item) => item.getAttribute("data-sidebar-space")));
  const heading = (spaceId: string) =>
    sidebar
      .locator(`[data-sidebar-space="${spaceId}"]`)
      .getByRole("button", { name: /^(Open|Collapse|Expand) / })
      .first();

  // A move shows before it is saved, and leaving the page can cancel the save.
  let saves = 0;
  page.on("response", (response) => {
    if (response.ok() && response.url().endsWith("/rpc/spaces/reorder")) saves += 1;
  });
  const reloadAfterSaves = async (count: number) => {
    await expect.poll(() => saves).toBe(count);
    await page.reload();
  };

  await expect.poll(order).toEqual([personal.id, second.id, third.id]);

  await heading(third.id).dragTo(heading(personal.id));
  await expect.poll(order).toEqual([third.id, personal.id, second.id]);
  await reloadAfterSaves(1);
  await expect.poll(order).toEqual([third.id, personal.id, second.id]);

  await heading(third.id).focus();
  await page.keyboard.press("Alt+ArrowDown");
  await page.keyboard.press("Alt+ArrowDown");
  await expect.poll(order).toEqual([personal.id, second.id, third.id]);
  await reloadAfterSaves(3);
  await expect.poll(order).toEqual([personal.id, second.id, third.id]);

  await heading(second.id).click({ button: "right" });
  const moveUp = page.getByRole("menuitem", { name: "Move space up", exact: true });
  await expect(moveUp).toBeEnabled();
  await captureScreenshot(page, testInfo, "space-context-menu");
  await moveUp.click();
  await expect.poll(order).toEqual([second.id, personal.id, third.id]);
  await reloadAfterSaves(4);
  await expect.poll(order).toEqual([second.id, personal.id, third.id]);

  await heading(second.id).click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Move space up", exact: true })).toBeDisabled();
  await page.keyboard.press("Escape");

  // Pinned chats lead their own Space without moving it up the list.
  const pinned = await rpc<{ id: string }>(page, "bots/create", {
    name: "Pinned",
    computerMode: "team",
  });
  await rpc(page, "bots/update", { botId: pinned.id, pinned: true });
  await page.reload();
  await expect(sidebar.locator(`[data-sidebar-group="space:${personal.id}:pinned"]`)).toContainText(
    "Pinned",
  );
  await expect.poll(order).toEqual([second.id, personal.id, third.id]);
});

test("the space Calendar shows Spanish weekdays and all-day entry details", async ({
  page,
}, testInfo) => {
  await signup(page, `calendar-es-${Date.now()}@rakazo.test`, "password12", "Calendar Tester");
  await completeOnboarding(page);

  const settings = await openUserSettings(page);
  await settings.getByTestId("ui-locale-select").click();
  await page.getByRole("option", { name: "Español", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "es");

  await rpc(page, "preferences/update", { labToggle: { feature: "calendar", enabled: true } });
  const { startsAt, weekdays } = await page.evaluate(() => {
    const now = new Date();
    const formatter = new Intl.DateTimeFormat("es", { weekday: "short" });
    return {
      startsAt: new Date(now.getFullYear(), now.getMonth(), 8).toISOString(),
      weekdays: Array.from({ length: 7 }, (_, index) =>
        formatter.format(new Date(2026, 0, 4 + index)),
      ),
    };
  });
  const title = "Jornada de planificación";
  await rpc(page, "calendar/createEntry", { title, startsAt, allDay: true, status: "planned" });
  await page.goto("/app/calendar");
  await expect(page.getByRole("heading", { name: "Calendario", exact: true })).toBeVisible();

  const calendar = page.getByRole("main");
  for (const weekday of weekdays) {
    await expect(calendar.getByText(weekday, { exact: true })).toBeInViewport();
  }
  await expect(calendar.getByText(/^(Sun|Mon)$/)).toHaveCount(0);
  const entry = calendar.getByRole("button", { name: title, exact: true });
  await expect(entry).toBeInViewport();
  await captureScreenshot(page, testInfo, "calendar-month-es");

  await entry.click();
  const dialog = page.getByRole("dialog", { name: title, exact: true });
  await expect(dialog.getByText("Todo el día", { exact: true })).toBeVisible();
  await expect(dialog.locator('[data-slot="badge"]')).toHaveText("Programado");
  await expect(dialog.getByText("planned", { exact: true })).toHaveCount(0);
  await captureScreenshot(page, testInfo, "calendar-entry-dialog-es");
});

test("a dialog taller than a zoomed-in window scrolls to its buttons", async ({
  page,
}, testInfo) => {
  await signup(page, `dialog-zoom-${Date.now()}@rakazo.test`, "password12", "Zoom Tester");
  await completeOnboarding(page);
  await rpc(page, "preferences/update", { labToggle: { feature: "calendar", enabled: true } });
  await page.goto("/app/calendar");
  await page.getByRole("button", { name: "New", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New calendar entry" });
  const title = dialog.getByLabel("Title");
  await title.fill("Planning day");

  // A 1280 by 1024 window at 400% zoom.
  await page.setViewportSize({ width: 320, height: 256 });
  await title.scrollIntoViewIfNeeded();
  await expect(title).toBeInViewport({ ratio: 1 });
  const save = dialog.getByRole("button", { name: "Save", exact: true });
  await save.scrollIntoViewIfNeeded();
  await expect(save).toBeInViewport({ ratio: 1 });
  await captureScreenshot(page, testInfo, "dialog-zoomed-in");
  await save.click();
  await expect(dialog).toHaveCount(0);
});
