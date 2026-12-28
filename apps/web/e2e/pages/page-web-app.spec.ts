import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type { Collection, CollectionRecord, PageDetail, PageSummary } from "@rakazo/contracts";
import {
  activeBotId,
  captureScreenshot,
  completeOnboarding,
  createNamedBot,
  openUserSettings,
  rpc,
  signup,
} from "../helpers/helpers";

const title = "Packing list";

async function makePackingPage(page: Page, use: string) {
  await page.setViewportSize({ width: 1280, height: 860 });
  await signup(page, `page-${use}-${Date.now()}@rakazo.test`, "password12", "App Maker");
  await completeOnboarding(page);
  const contents =
    use === "citations"
      ? "<Text>Pack your passport.</Text><Text>Bring a charger.</Text>"
      : '<Checklist items={[{ text: "Passport", done: false }, { text: "Charger", done: true }]} />';
  const source = `function Packing() {
    return <Page title="Packing list">
      <Section heading="Bags">${contents}</Section>
    </Page>;
  }
  export default Packing;`;
  const composer = page.getByRole("combobox", { name: /^Message/ });
  await composer.fill(
    `call save_page with ${JSON.stringify({ title, source, icon: "luggage", iconColor: "orange" })}\nthen say Done.`,
  );
  await composer.press("Enter");
  const card = page.getByTestId("page-card");
  await expect(card).toHaveCount(1, { timeout: 30_000 });
  return card;
}

test("a page opens on its own window, ready to install as an app", async ({ page }, testInfo) => {
  const card = await makePackingPage(page, "web-app");
  const { items } = await rpc<{ items: PageSummary[] }>(page, "pages/list", {
    botId: activeBotId(page),
  });
  const { appUrl } = await rpc<PageDetail>(page, "pages/get", {
    pageId: items[0]!.id,
    link: true,
  });
  await card.getByRole("button", { name: `Open ${title}` }).click();

  const [app] = await Promise.all([
    page.waitForEvent("popup"),
    page.getByRole("button", { name: "Install as app" }).click(),
  ]);
  expect(appUrl).toMatch(/\/page\/[^/?]+\?space=[^&]+$/);
  const launch = new URL(appUrl!);
  await expect(app).toHaveURL((opened) => opened.pathname === launch.pathname);
  await app.goto(launch.href);
  await expect(app).toHaveTitle(title);
  const manifest = await app.locator('link[rel="manifest"]').getAttribute("href");
  expect(manifest).toMatch(/^\/api\/v1\/pages\/[^/]+\/app\.webmanifest/);
  const response = await app.request.get(manifest!);
  // The installed app opens in the page's own Space whatever is selected when it starts.
  expect(await response.json()).toMatchObject({
    name: title,
    display: "standalone",
    start_url: launch.pathname + launch.search,
  });
  await expect(
    app
      .locator(`iframe[title="${title}"]`)
      .contentFrame()
      .locator("iframe#preview")
      .contentFrame()
      .getByText("Passport"),
  ).toBeVisible();
  await captureScreenshot(app, testInfo, "page-web-app");
  await app.close();
});

test("a private page opens its own print view in its Space", async ({ page }, testInfo) => {
  await makePackingPage(page, "print");
  const { items } = await rpc<{ items: PageSummary[] }>(page, "pages/list", {
    botId: activeBotId(page),
  });
  const { printUrl, shareUrl } = await rpc<PageDetail>(page, "pages/get", {
    pageId: items[0]!.id,
    link: true,
  });
  expect(shareUrl).toBeNull();
  expect(printUrl).toMatch(/\/page\/[^/?]+\/print\?space=[^&]+$/);
  await page.addInitScript(() => {
    window.print = () => {
      document.documentElement.dataset.printRequested = "true";
    };
  });
  await page.goto(printUrl!);
  const savePdf = page.getByRole("button", { name: "Download PDF" });
  await expect(savePdf).toBeVisible();
  await captureScreenshot(page, testInfo, "page-private-print");
  await savePdf.click();
  await expect(page.locator("html")).toHaveAttribute("data-print-requested", "true");
  await page.emulateMedia({ media: "print" });
  await expect(savePdf).toBeHidden();
  await expect(
    page
      .locator(`iframe[title="${title}"]`)
      .contentFrame()
      .locator("iframe#preview")
      .contentFrame()
      .getByText("Passport"),
  ).toBeVisible();
});

test("cite two page passages in a single chat draft", async ({ page }, testInfo) => {
  const card = await makePackingPage(page, "citations");
  await card.getByRole("button", { name: `Open ${title}` }).click();
  const frame = page
    .getByTestId("page-view")
    .locator(`iframe[title="${title}"]`)
    .contentFrame()
    .locator("iframe#preview")
    .contentFrame();
  for (const [text, note] of [
    ["Pack your passport.", "Check expiry"],
    ["Bring a charger.", "Add an adapter"],
  ] as const) {
    await frame.getByText(text, { exact: true }).click({ clickCount: 3 });
    await frame.getByRole("button", { name: "Cite", exact: true }).click();
    const field = page.getByTestId("quote-comment");
    await field.fill(note);
    await field.press("Enter");
    await expect(field).toBeHidden();
  }
  await expect(page.getByTestId("composer-quotes").getByTestId("reply-chip")).toHaveCount(2);
  await captureScreenshot(page, testInfo, "page-citations");
});

test("a page changes the list behind it and never shares it by public link", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await signup(page, `page-lists-${Date.now()}@rakazo.test`, "password12", "Deal Maker");
  await completeOnboarding(page);
  await createNamedBot(page, "Deal Maker");

  const list = await rpc<Collection>(page, "collections/create", {
    name: "Deals",
    fields: [
      { id: "name", name: "Name", type: "text", primary: true, required: true },
      { id: "value", name: "Value", type: "number" },
      {
        id: "stage",
        name: "Stage",
        type: "select",
        options: [
          { id: "lead", label: "Lead" },
          { id: "won", label: "Won" },
        ],
      },
    ],
  });
  for (const values of [
    { name: "Bakery refit", value: 1200, stage: "lead" },
    { name: "Garden design", value: 800, stage: "won" },
  ])
    await rpc(page, "collections/records/save", { collectionId: list.id, values });
  const saved = async () =>
    (
      await rpc<CollectionRecord[]>(page, "collections/records/list", { collectionId: list.id })
    ).map(({ values }) => `${values.name}: ${values.stage}`);

  const source = `/* page-sources {"deals": {"collection": "${list.id}", "allow": ["create", "update", "delete"]}} */
export default function Deals() {
  const deals = useCollection("deals");
  const won = deals.records.filter((deal) => deal.values.stage === "won");
  return <Page title="Deal board">
    <Metrics metrics={[{ value: "$" + won.reduce((sum, deal) => sum + deal.values.value, 0), label: "Won" }]} />
    <RecordBoard list={deals} groupBy="stage" fields={["value"]} />
  </Page>;
}`;
  const composer = page.getByRole("combobox", { name: /^Message/ });
  await composer.fill(
    `call save_page with ${JSON.stringify({ title: "Deal board", source })}\nthen say Done.`,
  );
  await composer.press("Enter");
  const card = page.getByTestId("page-card");
  await expect(card).toHaveCount(1, { timeout: 30_000 });
  await card.getByRole("button", { name: "Open Deal board" }).click();
  const frame = page
    .getByTestId("page-view")
    .locator('iframe[title="Deal board"]')
    .contentFrame()
    .locator("iframe#preview")
    .contentFrame();

  await expect(frame.getByText("$800", { exact: true })).toBeVisible();
  await frame.getByRole("button", { name: /Bakery refit/ }).click();
  await frame.getByLabel("Stage").selectOption("won");
  await frame.getByRole("button", { name: "Save" }).click();
  // Updates render optimistically via preview() before the RPC commits; the dialog closes once saved.
  await expect(frame.getByRole("button", { name: "Save" })).toBeHidden();
  await expect(frame.getByText("$2000", { exact: true })).toBeVisible();
  expect((await saved()).sort()).toEqual(["Bakery refit: won", "Garden design: won"]);

  await frame.getByRole("button", { name: /Garden design/ }).click();
  await frame.getByRole("button", { name: "Delete" }).click();
  await expect(frame.getByText("$1200", { exact: true })).toBeVisible();
  expect(await saved()).toEqual(["Bakery refit: won"]);
  await frame.getByRole("button", { name: "Undo" }).click();
  await expect(frame.getByText("$2000", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Share", exact: true }).click();
  await expect(page.getByText("Not for pages that show lists")).toBeVisible();
  await expect(page.getByRole("radio", { name: /Anyone with the link/ })).toBeDisabled();
  await captureScreenshot(page, testInfo, "page-list-board");
});

test("a phone-width browser opens Lists from the account menu", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signup(page, `phone-lists-${Date.now()}@rakazo.test`, "password12", "List Keeper");
  await completeOnboarding(page);
  await rpc<Collection>(page, "collections/create", {
    name: "Deals",
    fields: [{ id: "name", name: "Name", type: "text", primary: true, required: true }],
  });
  await page.reload();

  await page.getByRole("button", { name: "Open navigation" }).click();
  await page.getByTestId("bots-sidebar").getByTestId("user-menu-trigger").click();
  await expect(page.getByRole("button", { name: "Artifacts", exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "account-menu-lists-phone");
  await page.getByRole("button", { name: "Lists", exact: true }).click();
  await expect(page).toHaveURL(/\/app\/collections/);
  await expect(page.getByText("Deals", { exact: true }).first()).toBeVisible();
});
