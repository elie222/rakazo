import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type { PageDetail, PageSummary } from "@rakazo/contracts";
import {
  activeBotId,
  captureScreenshot,
  completeOnboarding,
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
