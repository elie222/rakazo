import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, signup } from "../helpers/helpers";

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "wait" });
});

/**
 * E2E has no chat-app credentials, so the conversation's waiting request is fixture data; the
 * page that opens from the chat app's link renders and answers it as it would live.
 */
test("answers a team-chat conversation's waiting approval from its link", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  await signup(page, `team-chat-approval-${stamp}@autobots.test`, "password12", "Team Approval");
  await completeOnboarding(page);

  let answered: unknown;
  const approval = {
    id: "message-1",
    threadId: "thread-1",
    seq: 4,
    role: "bot",
    botId: "bot-1",
    runId: "run-1",
    createdAt: new Date().toISOString(),
    blocks: [
      {
        kind: "ask",
        text: "Create the issue Launch checklist?",
        approvalEffectId: "effect-1",
        status: "pending",
        actions: [
          { id: "allow", label: "Allow once" },
          { id: "deny", label: "Deny" },
        ],
      },
    ],
  };
  await page.route("**/rpc/externalConversations/asks", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        json: { title: "#launch", messages: answered ? [] : [approval] },
      }),
    }),
  );
  await page.route("**/rpc/externalConversations/answer", (route) => {
    answered = route.request().postDataJSON();
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ json: { ok: true } }),
    });
  });

  await page.goto("/app/c/conv-1");
  await expect(page.getByRole("heading", { name: "#launch" })).toBeVisible();
  await expect(page.getByText("Create the issue Launch checklist?")).toBeVisible();
  await captureScreenshot(page, testInfo, "team-chat-approval");

  await page.getByRole("button", { name: "Allow once", exact: true }).click();
  await expect(page.getByText("Nothing is waiting on you here.")).toBeVisible();
  expect(answered).toMatchObject({
    json: { externalConversationId: "conv-1", runId: "run-1", messageId: "message-1" },
  });
});
