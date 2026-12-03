import { expect, test } from "@playwright/test";
import {
  captureScreenshot,
  completeOnboarding,
  openBotSettings,
  rpc,
  signup,
} from "../helpers/helpers";

test("a bot creator restricts a bot to chosen people and hides it from other Space members", async ({
  browser,
}, testInfo) => {
  const owner = await browser.newContext();
  const member = await browser.newContext();
  const ownerPage = await owner.newPage();
  const memberPage = await member.newPage();
  await owner.grantPermissions(["clipboard-read", "clipboard-write"]);
  const stamp = Date.now();

  await signup(ownerPage, `bot-share-owner-${stamp}@rakazo.test`, "password12", "Ada Owner");
  await completeOnboarding(ownerPage);
  const space = await rpc<{ id: string }>(ownerPage, "spaces/create", { name: "Product" });
  await ownerPage.reload();

  // Invite a second person into the Space.
  const ownerSidebar = ownerPage.locator("aside").first();
  await ownerSidebar.getByRole("button", { name: "Settings for Product" }).press("Enter");
  const ownerSettings = ownerPage.getByTestId("user-settings");
  await ownerSettings.getByRole("button", { name: "Invite" }).click();
  await ownerPage.getByRole("menuitem", { name: "Copy invite link" }).click();
  await expect(ownerPage.getByText("Invite link copied")).toBeVisible();
  const readClipboard = () => ownerPage.evaluate(() => navigator.clipboard.readText());
  await expect.poll(readClipboard).toMatch(/\/invite\//);
  const inviteUrl = await readClipboard();
  const invitePath = new URL(inviteUrl).pathname;

  await signup(memberPage, `bot-share-member-${stamp}@rakazo.test`, "password12", "Bob Member");
  await completeOnboarding(memberPage);
  await memberPage.goto(invitePath);
  await memberPage.getByRole("button", { name: "Join", exact: true }).click();
  await memberPage.waitForURL(/\/app/);

  const inProduct = { "x-rakazo-space-id": space.id };
  const post = async <T>(path: string, json: unknown) =>
    ownerPage.request
      .post(`/rpc/${path}`, { headers: inProduct, data: { json } })
      .then(async (response) => ((await response.json()) as { json: T }).json);

  const bot = await post<{ id: string }>("bots/create", {
    name: "Private Bot",
    title: "",
    description: "",
    notifyOnFinish: true,
    computerMode: "team",
    color: "#2A92FE",
  });

  // Member initially sees the Space-wide bot.
  await memberPage.evaluate((id) => localStorage.setItem("rakazo:space-id", id), space.id);
  await memberPage.goto(`/app/${bot.id}`);
  await expect(memberPage.getByPlaceholder("Message Private Bot")).toBeVisible();

  // Owner opens the bot's Sharing dialog and restricts it to creator/owners only.
  await ownerPage.evaluate((id) => localStorage.setItem("rakazo:space-id", id), space.id);
  await ownerPage.goto(`/app/${bot.id}`);
  await expect(ownerPage.getByPlaceholder("Message Private Bot")).toBeVisible();
  await openBotSettings(ownerPage);
  await expect(ownerPage.getByText("Everyone in this Space")).toBeVisible();
  await ownerPage.getByTestId("bot-sharing-change").click();
  const dialog = ownerPage.getByTestId("bot-sharing-dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Chosen people" }).click();
  await captureScreenshot(ownerPage, testInfo, "bot-sharing-dialog");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toBeHidden();
  await expect(ownerPage.getByText("Only its creator and the Space's owners")).toBeVisible();

  // Member can no longer access the restricted bot.
  const denied = await memberPage.request.post("/rpc/bots/get", {
    headers: inProduct,
    data: { json: { botId: bot.id } },
  });
  expect(denied.status()).toBeGreaterThanOrEqual(400);
});
