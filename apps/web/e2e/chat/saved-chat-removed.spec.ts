import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { completeOnboarding, createSpaceBot, rpc, signup } from "../helpers/helpers";

type SavedThread = { botId?: string; messages: unknown[] };

/** The bots whose messages this browser keeps on disk. */
function savedChats(page: Page) {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("rakazo-local-cache");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const rows = await new Promise<
      { kind: string; data: SavedThread & { thread?: SavedThread | null } }[]
    >((resolve, reject) => {
      const request = db.transaction("entries").objectStore("entries").getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    db.close();
    return rows
      .map(({ kind, data }) => (kind === "thread" ? data : data.thread))
      .filter((thread) => thread?.messages.length)
      .map((thread) => thread?.botId);
  });
}

test("a cleared chat and a bot deleted elsewhere leave no saved messages", async ({ page }) => {
  await signup(page, `saved-chat-${Date.now()}@rakazo.test`, "password12", "Test User");
  await completeOnboarding(page);
  const cleared = await createSpaceBot(page, "Cleared");
  const deleted = await createSpaceBot(page, "Deleted");
  for (const [id, name] of [
    [cleared, "Cleared"],
    [deleted, "Deleted"],
  ]) {
    await page.goto(`/app/${id}`);
    await page.getByPlaceholder(`Message ${name}`).fill(`Old words for ${name}`);
    await page.keyboard.press("Enter");
    await expect(page.getByText(`Old words for ${name}`).last()).toBeVisible();
    await expect.poll(() => savedChats(page)).toContain(id);
  }

  await page
    .locator("aside")
    .first()
    .getByRole("button", { name: /^Cleared/ })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Clear conversation", exact: true }).click();
  await page.getByRole("button", { name: "Clear", exact: true }).click();
  await expect.poll(() => savedChats(page)).not.toContain(cleared);

  // Deleted from another device while this one is away.
  await page.goto("about:blank");
  await rpc(page, "bots/remove", { botId: deleted, deleteMemories: false });
  await page.goto("/app");
  await expect.poll(() => savedChats(page)).not.toContain(deleted);
});
