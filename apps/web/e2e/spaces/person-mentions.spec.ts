import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, rpc, signup } from "../helpers/helpers";

async function inSpace<T>(page: Page, spaceId: string, path: string, json: unknown): Promise<T> {
  const response = await page.request.post(`/rpc/${path}`, {
    headers: { "x-rakazo-space-id": spaceId },
    data: { json },
  });
  const body = (await response.json()) as { json: T };
  expect(response.ok(), `${path} ${response.status()}`).toBe(true);
  return body.json;
}

test("naming another member with @ sends to them without waking the bot", async ({
  browser,
}, testInfo) => {
  const stamp = Date.now();
  const owner = await (await browser.newContext()).newPage();
  const member = await (await browser.newContext()).newPage();
  await signup(owner, `mention-owner-${stamp}@rakazo.test`, "password12", "Dana Owner");
  await completeOnboarding(owner);
  await signup(member, `mention-member-${stamp}@rakazo.test`, "password12", "Ada Member");
  await completeOnboarding(member);

  const home = await rpc<{ id: string }>(owner, "spaces/create", { name: "Home" });
  const invite = await rpc<{ url: string }>(owner, "spaces/invites/create", { spaceId: home.id });
  await rpc(member, "spaces/invites/accept", {
    token: new URL(invite.url).pathname.split("/").pop(),
  });
  const bot = await inSpace<{ id: string }>(owner, home.id, "bots/create", {
    name: "Family",
    title: "",
    description: "",
    notifyOnFinish: true,
    computerMode: "team",
  });

  await owner.evaluate((id) => localStorage.setItem("rakazo:space-id", id), home.id);
  await owner.goto(`/app/${bot.id}`);
  const composer = owner.getByRole("combobox", { name: "Message Family" });
  await composer.fill("@Ad");
  await captureScreenshot(owner, testInfo, "person-mention-picker");
  await owner.getByRole("option", { name: "@Ada Member", exact: true }).click();
  await expect(owner.getByTestId("mention-chip").filter({ hasText: "Ada Member" })).toBeVisible();
  await composer.pressSequentially("can you check the grocery list?");
  const sending = owner.waitForResponse((response) => response.url().endsWith("/rpc/threads/send"));
  await composer.press("Enter");

  const sent = await sending;
  expect(sent.ok()).toBe(true);
  const receipt = ((await sent.json()) as { json: Record<string, unknown> }).json;
  expect(receipt).not.toHaveProperty("runId");
  expect(receipt).not.toHaveProperty("taskId");
  await expect(owner.getByText("@Ada Member can you check the grocery list?")).toBeVisible();
  const thread = await inSpace<{ run: unknown; activeRuns?: unknown[] }>(
    owner,
    home.id,
    "threads/get",
    { botId: bot.id },
  );
  expect(thread.run).toBeNull();
  expect(thread.activeRuns ?? []).toEqual([]);
});
