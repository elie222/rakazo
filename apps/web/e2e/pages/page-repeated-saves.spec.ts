import { expect, test } from "@playwright/test";
import type { MessageBlock } from "@rakazo/contracts";
import {
  activeBotId,
  captureScreenshot,
  completeOnboarding,
  rpc,
  signup,
} from "../helpers/helpers";

test("a reply that saves a page repeatedly shows a single card at the latest version", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await signup(page, `page-repeated-saves-${Date.now()}@rakazo.test`, "password12", "Page Reader");
  await completeOnboarding(page);

  const title = "Seedling dashboard";
  const source = (count: number) =>
    `export default function Dashboard() {
      return <Page title="${title}"><Text>Seedlings ready: ${count}</Text></Page>;
    }`;
  const composer = page.getByRole("combobox", { name: /^Message/ });
  const transcript = page.getByTestId("transcript");
  const cards = transcript.getByTestId("page-card").filter({ hasText: title });
  const pageBlocks = async () => {
    const { messages } = await rpc<{ messages: Array<{ blocks: MessageBlock[] }> }>(
      page,
      "threads/messages",
      { botId: activeBotId(page) },
    );
    return messages
      .flatMap(({ blocks }) => blocks)
      .filter((block) => block.kind === "page")
      .filter((block) => block.title === title);
  };

  await composer.fill(
    `call save_page with ${JSON.stringify({ title, source: source(1) })}\nthen say Dashboard created.`,
  );
  await composer.press("Enter");
  await expect(cards).toHaveCount(1);
  await expect(transcript.getByText("Dashboard created.", { exact: true })).toBeVisible();
  const [original] = await pageBlocks();
  expect(original).toMatchObject({ version: 1 });

  const updates = [2, 3, 4].map((count) =>
    JSON.stringify({ pageId: original!.pageId, source: source(count) }),
  );
  await composer.fill(
    `call save_page with ${updates.join("\nthen save_page with ")}\nthen say Dashboard updated.`,
  );
  await composer.press("Enter");

  await expect(transcript.getByText("Dashboard updated.", { exact: true })).toBeVisible();
  await expect(cards).toHaveCount(2);
  expect((await pageBlocks()).sort((a, b) => a.version - b.version)).toEqual([
    original,
    { ...original, version: 4 },
  ]);

  const updatedCard = cards.last();
  const preview = updatedCard
    .frameLocator(`iframe[title="${title}"]`)
    .frameLocator("iframe#preview");
  await updatedCard.scrollIntoViewIfNeeded();
  await expect(updatedCard).toBeInViewport({ ratio: 1 });
  await expect(preview.getByText("Seedlings ready: 4", { exact: true })).toBeInViewport({
    ratio: 1,
  });
  await captureScreenshot(page, testInfo, "one-page-card-repeated-saves");
});
