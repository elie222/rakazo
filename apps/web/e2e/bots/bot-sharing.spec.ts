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
  const ownerPage = await (await browser.newContext()).newPage();
  const memberPage = await (await browser.newContext()).newPage();
  const stamp = Date.now();

  await signup(ownerPage, `bot-share-owner-${stamp}@rakazo.test`, "password12", "Ada Owner");
  await completeOnboarding(ownerPage);
  await signup(memberPage, `bot-share-member-${stamp}@rakazo.test`, "password12", "Bob Member");
  await completeOnboarding(memberPage);
  const space = await rpc<{ id: string }>(ownerPage, "spaces/create", { name: "Product" });
  const invite = await rpc<{ url: string }>(ownerPage, "spaces/invites/create", {
    spaceId: space.id,
  });
  await rpc(memberPage, "spaces/invites/accept", {
    token: new URL(invite.url).pathname.split("/").pop(),
  });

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
