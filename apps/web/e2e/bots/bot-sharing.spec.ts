import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import {
  captureScreenshot,
  completeOnboarding,
  openBotPanel,
  rpc,
  signup,
} from "../helpers/helpers";

async function createBot(page: Page, spaceId: string, name: string) {
  const response = await page.request.post("/rpc/bots/create", {
    headers: { "x-rakazo-space-id": spaceId },
    data: {
      json: {
        name,
        title: "",
        description: "",
        notifyOnFinish: true,
        computerMode: "dedicated",
      },
    },
  });
  expect(response.ok()).toBe(true);
  return ((await response.json()) as { json: { id: string } }).json;
}

async function useSpace(page: Page, spaceId: string) {
  await page.evaluate((id) => localStorage.setItem("rakazo:space-id", id), spaceId);
  await page.reload();
}

async function inviteByLink(ownerPage: Page) {
  const sidebar = ownerPage.locator("aside").first();
  await sidebar.getByRole("button", { name: "Settings for Home" }).press("Enter");
  const settings = ownerPage.getByTestId("user-settings");
  await settings.getByRole("button", { name: "Invite" }).click();
  await ownerPage.getByRole("menuitem", { name: "Copy invite link" }).click();
  await expect(ownerPage.getByText("Invite link copied")).toBeVisible();
  const url = await ownerPage.evaluate(() => navigator.clipboard.readText());
  expect(url).toMatch(/\/invite\//);
  return new URL(url).pathname;
}

test("a bot shared with chosen people appears only for them", async ({ browser }, testInfo) => {
  test.setTimeout(180_000);
  const owner = await browser.newContext();
  const member = await browser.newContext();
  const ownerPage = await owner.newPage();
  const memberPage = await member.newPage();
  await owner.grantPermissions(["clipboard-read", "clipboard-write"]);
  const stamp = Date.now();

  await signup(ownerPage, `bot-share-owner-${stamp}@rakazo.test`, "password12", "Ada Owner");
  await completeOnboarding(ownerPage);
  const home = await rpc<{ id: string }>(ownerPage, "spaces/create", { name: "Home" });
  await useSpace(ownerPage, home.id);

  const invitePath = await inviteByLink(ownerPage);
  await memberPage.goto(invitePath);
  await signup(memberPage, `bot-share-member-${stamp}@rakazo.test`, "password12", "Bob Member");
  await completeOnboarding(memberPage);
  await memberPage.goto(invitePath);
  await memberPage.getByRole("button", { name: "Join", exact: true }).click();
  await memberPage.waitForURL(/\/app/);
  await useSpace(memberPage, home.id);

  await createBot(ownerPage, home.id, "Shared helper");
  const privateBot = await createBot(ownerPage, home.id, "Private helper");
  await useSpace(ownerPage, home.id);
  await ownerPage.goto(`/app/${privateBot.id}`);
  await openBotPanel(ownerPage);

  await expect(ownerPage.getByTestId("bot-sharing-summary")).toHaveText("Everyone in this Space");
  await ownerPage.getByTestId("bot-sharing-change").click();
  const dialog = ownerPage.getByTestId("bot-sharing-dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Chosen people" }).click();
  await captureScreenshot(ownerPage, testInfo, "bot-sharing-chosen-people");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toBeHidden();
  await expect(ownerPage.getByTestId("bot-sharing-summary")).toHaveText(
    "Only its creator and the Space's owners",
  );

  await useSpace(memberPage, home.id);
  const sidebar = memberPage.locator("aside").first();
  await expect(sidebar.getByText("Shared helper", { exact: true })).toBeVisible();
  await expect(sidebar.getByText("Private helper", { exact: true })).toHaveCount(0);
  await captureScreenshot(memberPage, testInfo, "bot-sharing-member-without-it");

  await ownerPage.goto(`/app/${privateBot.id}`);
  await openBotPanel(ownerPage);
  await ownerPage.getByTestId("bot-sharing-change").click();
  const again = ownerPage.getByTestId("bot-sharing-dialog");
  await again.getByRole("checkbox", { name: /Bob Member/ }).check();
  await again.getByRole("button", { name: "Save" }).click();
  await expect(again).toBeHidden();
  await expect(ownerPage.getByTestId("bot-sharing-summary")).toHaveText("1 chosen person");

  await useSpace(memberPage, home.id);
  await expect(sidebar.getByText("Private helper", { exact: true })).toBeVisible();
  await captureScreenshot(memberPage, testInfo, "bot-sharing-member-with-it");
});
