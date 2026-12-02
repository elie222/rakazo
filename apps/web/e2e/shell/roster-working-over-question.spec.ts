import { expect, test } from "@playwright/test";
import type { ThreadSnapshot } from "@rakazo/contracts";
import {
  activeBotId,
  captureScreenshot,
  completeOnboarding,
  createNamedBot,
  rpc,
  signup,
} from "../helpers/helpers";

test("the bot roster shows live work ahead of an unanswered question", async ({
  page,
}, testInfo) => {
  await page.addInitScript(() => localStorage.setItem("rakazo.botsSidebarDensity", "compact"));
  await signup(page, `roster-question-${Date.now()}@rakazo.test`, "password12", "Sample");
  await completeOnboarding(page);
  const chiefId = activeBotId(page);
  const botId = await createNamedBot(page, "Scout");
  const { id: groupId } = await rpc<{ id: string }>(page, "groups/create", {
    name: "Research team",
    botIds: [botId, chiefId],
  });

  const directChat = { botId };
  const groupChat = { groupId };
  const rosterRow = page.getByTestId("bots-sidebar").locator(`[data-roster-bot-id="${botId}"]`);
  const questionStatus = rosterRow.getByText("Needs an answer", { exact: true });
  const readChat = (target: typeof directChat | typeof groupChat) =>
    rpc<ThreadSnapshot>(page, "threads/get", target);

  await rpc(page, "threads/send", {
    ...directChat,
    text: "pick from these cities with tappable choices",
  });
  await expect.poll(async () => (await readChat(directChat)).run?.status).toBe("waiting_input");
  await page.reload();
  const question = page.getByTestId("question-card").getByRole("button", { name: "Berlin" });
  await expect(question).toBeEnabled();
  await expect(questionStatus).toBeVisible();
  await captureScreenshot(page, testInfo, "roster-needs-an-answer");

  try {
    await rpc(page, "threads/send", {
      ...groupChat,
      text: "@Scout keep working until I stop you",
    });
    await expect
      .poll(async () => {
        const run = (await readChat(groupChat)).run;
        return { botId: run?.botId, status: run?.status };
      })
      .toEqual({ botId, status: "running" });
    await expect.poll(async () => (await readChat(directChat)).run?.status).toBe("waiting_input");

    await page.reload();
    await expect(question).toBeEnabled();
    await expect(rosterRow.getByText("Working…", { exact: true })).toBeVisible();
    await expect(rosterRow.locator('[data-working="true"]')).toBeVisible();
    await expect(questionStatus).toHaveCount(0);
    await captureScreenshot(page, testInfo, "roster-working-over-open-question");
  } finally {
    await rpc(page, "threads/stop", groupChat);
  }
});
