import { expect, test } from "@playwright/test";
import type { MemorySuggestion, MemorySuggestionList } from "@rakazo/contracts";
import {
  activeBotId,
  captureScreenshot,
  completeOnboarding,
  openBotPanel,
  rpc,
  signup,
} from "../helpers/helpers";

test("a reviewer edits, approves and declines a private bot's suggested learnings", async ({
  page,
}, testInfo) => {
  await signup(page, `memory-suggestions-${Date.now()}@rakazo.test`, "password12", "Reviewer");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  await rpc(page, "bots/update", { botId, conversationMode: "private" });

  // The offline server runs no model to suggest a learning, so the pending list is presented.
  const pending = (id: string, content: string): MemorySuggestion => ({
    id,
    botId,
    content,
    mine: false,
    createdAt: new Date().toISOString(),
  });
  let list: MemorySuggestionList = {
    canReview: true,
    suggestions: [
      pending("suggestion-invoices", "Invoices go out on the last Friday of each month."),
      pending("suggestion-units", "Quote prices in euros, with VAT shown separately."),
    ],
  };
  const reviews: unknown[] = [];
  await page.route("**/rpc/memory/suggestions", (route) => route.fulfill({ json: { json: list } }));
  await page.route("**/rpc/memory/reviewSuggestion", async (route) => {
    const { json } = route.request().postDataJSON() as {
      json: { suggestionId: string };
    };
    reviews.push(json);
    list = {
      ...list,
      suggestions: list.suggestions.filter((entry) => entry.id !== json.suggestionId),
    };
    await route.fulfill({ json: { json: { ok: true } } });
  });

  await page.reload();
  await openBotPanel(page);
  const section = page.getByTestId("bot-memory-suggestions");
  const rows = section.getByTestId("memory-suggestion");
  await expect(rows).toHaveCount(2);
  await captureScreenshot(page, testInfo, "bot-memory-suggestions");

  await rows.first().getByRole("button", { name: "Edit", exact: true }).click();
  const field = section.getByRole("textbox", { name: "Edit suggestion" });
  await field.fill("Invoices go out on the last working day of each month.");
  await captureScreenshot(page, testInfo, "bot-memory-suggestion-edit");
  await rows.first().getByRole("button", { name: "Approve", exact: true }).click();
  await expect(rows).toHaveCount(1);

  await rows.first().getByRole("button", { name: "Decline", exact: true }).click();
  await expect(section).toHaveCount(0);
  expect(reviews).toEqual([
    {
      suggestionId: "suggestion-invoices",
      decision: "approve",
      content: "Invoices go out on the last working day of each month.",
    },
    { suggestionId: "suggestion-units", decision: "reject" },
  ]);
});
