import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import {
  captureScreenshot,
  completeOnboarding,
  openUserSettings,
  rpc,
  signup,
} from "../helpers/helpers";

type OrganizationList = {
  organizations: Array<{ id: string; name: string; defaultSpaceId: string }>;
};

test.afterEach(async ({ page }) => {
  // Not "wait": a handler whose fulfill() lost a race to the route teardown never settles,
  // and "wait" would then hang the test to its timeout.
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

function selectedSpace(page: Page) {
  return page.evaluate(() => window.localStorage.getItem("rakazo:space-id"));
}

async function openAvatarMenu(page: Page) {
  await page.getByTestId("user-menu-trigger").click();
  const menu = page.locator('[data-slot="popover-content"]');
  await expect(menu.getByRole("button", { name: "Settings", exact: true })).toBeVisible();
  return menu;
}

/** Closes the avatar menu and its submenu together; Escape would close only the submenu. */
async function closeAvatarMenu(page: Page) {
  await page.getByTestId("user-menu-trigger").click();
  await expect(page.locator('[data-slot="popover-content"]')).toHaveCount(0);
}

/** Opens the avatar menu's organization submenu, which lists them and starts a new one. */
async function openOrganizationMenu(page: Page) {
  await openAvatarMenu(page);
  await page.getByTestId("organization-menu-trigger").click();
  const submenu = page.locator('[data-slot="popover-content"]').last();
  await expect(submenu.getByRole("button", { name: "New organization" })).toBeVisible();
  return submenu;
}

/** Resolves once a chat other than `leaving` is open, outside settings. */
function chatOpened(page: Page, leaving: string) {
  return page.waitForURL(
    (url) =>
      /^\/app\/[^/]+$/.test(url.pathname) &&
      url.pathname !== leaving &&
      !url.searchParams.has("settings"),
  );
}

async function switchFromAvatarMenu(page: Page, name: string, spaceId: string) {
  const leaving = new URL(page.url()).pathname;
  const menu = await openOrganizationMenu(page);
  await menu.getByRole("button", { name, exact: true }).click();
  await chatOpened(page, leaving);
  expect(await selectedSpace(page)).toBe(spaceId);
}

test("new private Spaces belong to the organization shown in settings", async ({ page }) => {
  await signup(page, `org-settings-${Date.now()}@rakazo.test`, "password12", "Org Owner");
  await completeOnboarding(page);
  const work = await rpc<{ id: string; defaultSpaceId: string }>(page, "organizations/create", {
    name: "Work",
  });
  await page.goto(`/app?settings=spaces&space=${work.defaultSpaceId}`);
  const settings = page.getByTestId("settings-spaces");
  await expect(settings.getByRole("button", { name: "Manage Work" })).toBeVisible();
  expect(await selectedSpace(page)).not.toBe(work.defaultSpaceId);
  await settings.getByRole("button", { name: "New private space" }).click();
  const dialog = page.getByRole("dialog", { name: "New space" });
  await dialog.getByLabel("Name").fill("Projects");
  await dialog.getByRole("button", { name: "Create space", exact: true }).click();
  await expect
    .poll(async () => {
      const { spaces } = await rpc<{
        spaces: { name: string; inboxOrganization?: { id: string } }[];
      }>(page, "spaces/list", { inbox: true });
      return spaces.find((space) => space.name === "Projects")?.inboxOrganization?.id;
    })
    .toBe(work.id);
});

test("create, switch, rename and delete an organization", async ({ page }, testInfo) => {
  const stamp = Date.now();
  await signup(page, `organizations-${stamp}@rakazo.test`, "password12", "Org Owner");
  await completeOnboarding(page);

  // The avatar menu names the active organization and opens its switcher.
  let settings = await openUserSettings(page);
  await settings.getByTestId("settings-nav-organization").click();
  const single = settings.getByTestId("organization-settings");
  await expect(single.getByLabel("Name")).toHaveValue("Personal");
  await expect(single.getByRole("button", { name: /^Members/ })).toBeVisible();
  // The options menu is in the page header, next to the close button.
  await settings
    .getByTestId("settings-header")
    .getByRole("button", { name: "Organization options" })
    .click();
  await expect(page.getByRole("menuitem", { name: "Activity log" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Delete organization" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await captureScreenshot(page, testInfo, "org-settings-single");
  await single.getByRole("button", { name: "Policies" }).click();
  const guests = settings.getByRole("switch", { name: "Allow new guests" });
  await expect(guests).toBeChecked();
  await guests.click();
  await expect(guests).not.toBeChecked();
  await captureScreenshot(page, testInfo, "organization-policies");
  await settings.getByRole("button", { name: "Back", exact: true }).click();
  await single.getByRole("button", { name: "Shared logins" }).click();
  await expect(settings.getByRole("heading", { name: "Shared logins" })).toBeVisible();
  await expect(settings.getByText("Protected sign-in is unavailable.")).toBeVisible();
  await captureScreenshot(page, testInfo, "organization-shared-logins");
  await settings.getByRole("button", { name: "Back", exact: true }).click();
  await page.keyboard.press("Escape");

  let menu = await openOrganizationMenu(page);
  await expect(menu.getByRole("button", { name: "Personal", exact: true })).toHaveAttribute(
    "aria-current",
    "true",
  );
  await captureScreenshot(page, testInfo, "org-menu-single");
  await menu.getByRole("button", { name: "New organization" }).click();
  const create = page.getByRole("dialog", { name: "Create organization" });
  await create.getByLabel("Name").fill("Work");
  await captureScreenshot(page, testInfo, "org-create-dialog");

  // Hold the new organization on onboarding's model step so its account menu can be seen.
  // The rewrites are tracked so they can be finished before interception stops: waiting on
  // Playwright's own bookkeeping can hang when a fulfill() loses a race to the teardown.
  let holdModelStep = true;
  const rewrites = new Set<Promise<void>>();
  await page.route("**/rpc/me", (route) => {
    if (!holdModelStep) return route.fallback();
    const rewrite = (async () => {
      try {
        const response = await route.fetch();
        const body = (await response.json()) as { json: Record<string, unknown> };
        await route.fulfill({ response, json: { json: { ...body.json, needsModel: true } } });
      } catch {
        await route.abort().catch(() => {});
      }
    })();
    rewrites.add(rewrite);
    return rewrite.finally(() => rewrites.delete(rewrite));
  });
  await create.getByRole("button", { name: "Create", exact: true }).click();
  await page.waitForURL(/\/onboarding/);
  await expect(page.getByRole("heading", { name: "Connect a model" })).toBeVisible();

  const { organizations } = await rpc<OrganizationList>(page, "organizations/list", {});
  const personal = organizations.find((organization) => organization.name === "Personal")!;
  const work = organizations.find((organization) => organization.name === "Work")!;
  expect(organizations).toHaveLength(2);
  expect(await selectedSpace(page)).toBe(work.defaultSpaceId);

  await page.getByTestId("account-menu").click();
  await expect(page.getByRole("menuitemradio", { name: "Work" })).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await expect(page.getByRole("menuitemradio", { name: "Personal" })).toHaveAttribute(
    "aria-checked",
    "false",
  );
  await captureScreenshot(page, testInfo, "org-account-menu-onboarding");
  holdModelStep = false;
  await Promise.all([...rewrites]);
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.getByRole("menuitemradio", { name: "Personal" }).click();
  await chatOpened(page, "");
  expect(await selectedSpace(page)).toBe(personal.defaultSpaceId);

  // Two organizations: both are listed, the active one checked.
  menu = await openOrganizationMenu(page);
  await expect(menu.getByRole("button", { name: "Personal", exact: true })).toHaveAttribute(
    "aria-current",
    "true",
  );
  await expect(menu.getByRole("button", { name: "Work", exact: true })).not.toHaveAttribute(
    "aria-current",
    "true",
  );
  await captureScreenshot(page, testInfo, "org-menu-two-orgs");
  await closeAvatarMenu(page);

  // Work starts empty: the account already has chats, so no Rakazo is made there.
  menu = await openOrganizationMenu(page);
  await menu.getByRole("button", { name: "Work", exact: true }).click();
  await expect.poll(() => selectedSpace(page)).toBe(work.defaultSpaceId);
  await expect(
    page.locator("main").getByRole("button", { name: "New bot", exact: true }),
  ).toBeVisible();

  const inWork = async <T>(procedure: string, json: unknown) => {
    const response = await page.request.post(`/rpc/${procedure}`, {
      headers: { "x-rakazo-space-id": work.defaultSpaceId },
      data: { json },
    });
    expect(response.ok()).toBe(true);
    return ((await response.json()) as { json: T }).json;
  };
  const scout = await inWork<{ id: string }>("bots/create", {
    name: "Scout",
    computerMode: "team",
  });
  const helper = await inWork<{ id: string }>("bots/create", {
    name: "Helper",
    computerMode: "team",
  });
  const workChat = `/app/${scout.id}`;
  // Open Scout first, so the roster settling on the new bots cannot pass for the switch away.
  await page.goto(workChat);
  await expect(page.getByPlaceholder("Message Scout")).toBeVisible();
  await switchFromAvatarMenu(page, "Personal", personal.defaultSpaceId);

  // The rail lists both organizations and marks unread chats waiting in the other one.
  await inWork("threads/markUnread", { botId: scout.id });
  await page.reload();
  const rail = page.getByTestId("app-rail");
  await expect(rail.getByRole("button", { name: "Personal", exact: true })).toHaveAttribute(
    "aria-current",
    "true",
  );
  const workInRail = rail.getByRole("button", { name: "Work (unread)", exact: true });
  await expect(workInRail).toBeVisible();
  const filter = page.getByRole("combobox", { name: "Filter by organization" });
  const scoutRow = page.locator(`[data-roster-bot-id="${scout.id}"]`);
  await expect(filter).toContainText("All organizations");
  await expect(scoutRow.getByText("Work", { exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "org-rail-unread");
  await filter.click();
  await page.getByRole("option", { name: "Personal", exact: true }).click();
  await expect(scoutRow).toHaveCount(0);
  await filter.click();
  await page.getByRole("option", { name: "All organizations", exact: true }).click();
  await expect(scoutRow).toBeVisible();
  expect(await selectedSpace(page)).toBe(personal.defaultSpaceId);
  await workInRail.click();
  await expect.poll(() => selectedSpace(page)).toBe(work.defaultSpaceId);
  await expect(rail.getByRole("button", { name: "Work", exact: true })).toHaveAttribute(
    "aria-current",
    "true",
  );

  // A link to a chat in another organization opens it there.
  await page.goto(workChat);
  await expect.poll(() => selectedSpace(page)).toBe(work.defaultSpaceId);
  await expect(page).toHaveURL((url) => url.pathname === workChat);

  // So does a link to a group chat there.
  const standup = await inWork<{ id: string }>("groups/create", {
    name: "Standup",
    botIds: [scout.id, helper.id],
  });
  await switchFromAvatarMenu(page, "Personal", personal.defaultSpaceId);
  await page.goto(`/app/g/${standup.id}`);
  await expect.poll(() => selectedSpace(page)).toBe(work.defaultSpaceId);
  await expect(page).toHaveURL((url) => url.pathname === `/app/g/${standup.id}`);

  settings = await openUserSettings(page);
  await settings.getByTestId("settings-nav-organization").click();
  const organization = settings.getByTestId("organization-settings");
  const name = organization.getByLabel("Name");
  await expect(name).toHaveValue("Work");
  await captureScreenshot(page, testInfo, "org-settings");
  await name.fill("Acme");
  await name.press("Enter");
  await expect
    .poll(async () =>
      (await rpc<OrganizationList>(page, "organizations/list", {})).organizations.map(
        (item) => item.name,
      ),
    )
    .toEqual(["Personal", "Acme"]);

  await settings
    .getByTestId("settings-header")
    .getByRole("button", { name: "Organization options" })
    .click();
  await page.getByRole("menuitem", { name: "Delete organization" }).click();
  const confirm = page.getByRole("alertdialog", { name: "Delete Acme?" });
  const remove = confirm.getByRole("button", { name: "Delete", exact: true });
  await expect(remove).toBeDisabled();
  await confirm.getByLabel("Type Acme to confirm").fill("acme");
  await expect(remove).toBeDisabled();
  await confirm.getByLabel("Type Acme to confirm").fill("Acme");
  await expect(remove).toBeEnabled();
  await captureScreenshot(page, testInfo, "org-delete-confirm");
  const leaving = new URL(page.url()).pathname;
  await remove.click();
  await chatOpened(page, leaving);
  expect(await selectedSpace(page)).toBe(personal.defaultSpaceId);

  menu = await openOrganizationMenu(page);
  await expect(menu.getByRole("button", { name: "Acme", exact: true })).toHaveCount(0);
  await expect(menu.getByRole("button", { name: "Personal", exact: true })).toHaveAttribute(
    "aria-current",
    "true",
  );
});

const auditTest = test.extend({ locale: "de-DE", timezoneId: "America/New_York" });

auditTest("owner activity log uses the UI language", async ({ page }, testInfo) => {
  await page.addInitScript(() => localStorage.setItem("rakazo.uiLocale", "en"));
  await signup(page, `audit-log-${Date.now()}@rakazo.test`, "password12", "Audit Owner");
  await completeOnboarding(page);
  await rpc(page, "spaces/create", { name: "Audited space" });

  const settings = await openUserSettings(page, "organization");
  // The organization page stays about the organization; the log is behind the header menu.
  await expect(settings.getByTestId("audit-log")).toHaveCount(0);
  await settings
    .getByTestId("settings-header")
    .getByRole("button", { name: "Organization options" })
    .click();
  await page.getByRole("menuitem", { name: "Activity log" }).click();

  const log = settings.getByTestId("audit-log");
  await expect(log.getByRole("heading", { name: "Activity log" })).toBeVisible();
  await expect(log.getByRole("button", { name: "Export" })).toBeEnabled();
  const creation = log.getByRole("listitem").filter({ hasText: "space.created" });
  await expect(creation).toContainText("Audited space");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  const time = creation.locator("time");
  await expect(time).toHaveAttribute("datetime", /^\d{4}-\d{2}-\d{2}T/);
  const formats = await time.evaluate((element) => {
    const iso = element.getAttribute("datetime");
    if (!iso) throw new Error("Missing audit timestamp");
    const date = new Date(iso);
    return {
      app: date.toLocaleString("en"),
      browser: date.toLocaleString(),
      utc: date.toLocaleString("en", { timeZone: "UTC" }),
    };
  });
  expect(formats.app).not.toBe(formats.browser);
  expect(formats.app).not.toBe(formats.utc);
  await expect(time).toHaveText(formats.app);
  await captureScreenshot(page, testInfo, "audit-log");

  await log.getByRole("button", { name: "Back" }).click();
  await expect(settings.getByTestId("organization-settings")).toBeVisible();
  await expect(settings.getByTestId("audit-log")).toHaveCount(0);
});
