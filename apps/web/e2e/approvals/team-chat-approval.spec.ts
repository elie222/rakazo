import { readFileSync } from "node:fs";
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
  await signup(page, `team-chat-approval-${stamp}@rakazo.test`, "password12", "Team Approval");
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

test("shows a connected app's card from a team-chat reply's link", async ({ page }, testInfo) => {
  const stamp = Date.now();
  await signup(page, `team-chat-card-${stamp}@rakazo.test`, "password12", "Team Card");
  await completeOnboarding(page);

  const cardMessage = {
    id: "message-2",
    threadId: "thread-1",
    seq: 5,
    role: "bot",
    botId: "bot-1",
    runId: "run-2",
    createdAt: new Date().toISOString(),
    blocks: [
      {
        kind: "app",
        artifactId: "app-forecast",
        server: "Forecast",
        tool: "get_forecast",
        toolArguments: { city: "Lisbon", days: 5 },
        toolResult: {
          structuredContent: {
            city: "Lisbon",
            unit: "°C",
            days: [
              { day: "Fri", high: 17, low: 12, sky: "rain" },
              { day: "Sat", high: 23, low: 14, sky: "sun" },
            ],
          },
        },
      },
    ],
  };
  let requested: unknown;
  await page.route("**/rpc/externalConversations/asks", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ json: { title: "#launch", messages: [] } }),
    }),
  );
  await page.route("**/rpc/externalConversations/card", (route) => {
    requested = route.request().postDataJSON();
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ json: cardMessage }),
    });
  });
  await page.route("**/api/artifacts/*", (route) =>
    route.fulfill({
      body: readFileSync(new URL("../fixtures/mcp-app-forecast.html", import.meta.url), "utf8"),
      contentType: "text/html;profile=mcp-app",
    }),
  );

  await page.goto("/app/c/conv-1?card=message-2");
  await expect(page.getByRole("heading", { name: "#launch" })).toBeVisible();
  const view = page.frameLocator('iframe[title="Forecast"]').frameLocator("#app");
  await expect(view.getByRole("heading", { name: /Lisbon/ })).toBeVisible();
  await expect(page.getByText("Nothing is waiting on you here.")).toBeHidden();
  expect(requested).toMatchObject({
    json: { externalConversationId: "conv-1", messageId: "message-2" },
  });
  await captureScreenshot(page, testInfo, "team-chat-app-card");
});
