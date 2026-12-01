import type { Locator, Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { activeBotId, completeOnboarding, rpc, signup } from "../helpers/helpers";

async function box(locator: Locator) {
  const rect = await locator.boundingBox();
  if (!rect) throw new Error("control is not visible");
  return { centreY: rect.y + rect.height / 2, width: rect.width, height: rect.height };
}

/** Scrolls the panel that holds `inside` and returns how far it can scroll. */
async function scrollPanel(inside: Locator, to: "top" | "bottom") {
  return inside.evaluate((element, target) => {
    const scroller = element.closest(".rk-scroll");
    if (!scroller) throw new Error("control is not inside a scrolling panel");
    scroller.scrollTo(0, target === "top" ? 0 : scroller.scrollHeight);
    return scroller.scrollHeight - scroller.clientHeight;
  }, to);
}

async function expectIconButtons(controls: Locator[], centreY: number) {
  for (const control of await Promise.all(controls.map(box))) {
    expect(control.centreY).toBe(centreY);
    expect({ width: control.width, height: control.height }).toEqual({ width: 36, height: 36 });
  }
}

async function setUp(page: Page, shell: boolean) {
  if (shell) {
    await page.addInitScript(() => {
      Object.defineProperty(window, "rakazoDesktop", {
        value: { platform: "darwin", nativeWindowFrame: false, window: {} },
      });
    });
  }
  await signup(page, `top-row-${Date.now()}@rakazo.test`, "password12", "Sample");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  await rpc(page, "onboarding/dismissFocus", { botId });
  return botId;
}

for (const shell of [false, true]) {
  test(`top row buttons share one centre line and size${shell ? " in the desktop shell" : ""}`, async ({
    page,
  }) => {
    // Short enough that the open panel scrolls.
    await page.setViewportSize({ width: 1280, height: 420 });
    const botId = await setUp(page, shell);
    const second = await rpc<{ id: string }>(page, "bots/create", {
      name: "Second",
      computerMode: "team",
    });
    const group = await rpc<{ id: string }>(page, "groups/create", {
      name: "Review room",
      botIds: [botId, second.id],
    });
    // More routines than the panel previews, so the panel offers the full list.
    for (const name of ["Daily report", "Weekly digest", "Inbox sweep", "Monthly recap"]) {
      await rpc(page, "routines/create", {
        botId,
        name,
        prompt: "Prepare the report.",
        crons: ["0 9 * * *"],
        timezone: "UTC",
        active: true,
      });
    }
    await page.reload();

    const pill = page.getByTestId("bot-settings-trigger");
    await pill.click();
    const panelMore = page.getByRole("button", { name: "More actions" });
    const panelClose = page.getByRole("button", { name: "Close panel" });
    await expect(panelMore).toBeVisible();

    const centreY = (await box(pill)).centreY;
    await expectIconButtons(
      [
        page.getByTestId("minimize-bots-sidebar"),
        page.getByTestId("sidebar-search-trigger"),
        page.getByRole("button", { name: "Activity" }),
        page.getByTestId("create-menu-trigger"),
        page.getByTestId("call-button"),
        page.getByRole("button", { name: "Meetings" }),
        panelMore,
        panelClose,
      ],
      centreY,
    );

    // The panel header stays put while the panel body scrolls.
    expect(await scrollPanel(panelClose, "bottom")).toBeGreaterThan(0);
    await expectIconButtons([panelMore, panelClose], centreY);
    await scrollPanel(panelClose, "top");

    // The routines list and the routine editor keep the row where it is too.
    await page
      .getByTestId("bot-settings")
      .getByRole("button", { name: /Routines/ })
      .click();
    const back = page.getByRole("button", { name: "Back" });
    await expectIconButtons([back, panelClose], centreY);
    await page.getByRole("button", { name: /Daily report/ }).click();
    const editorClose = page.getByRole("button", { name: "Close", exact: true });
    await expect(editorClose).toBeVisible();
    await expectIconButtons([page.getByRole("button", { name: "Back" }), editorClose], centreY);
    expect(await scrollPanel(editorClose, "bottom")).toBeGreaterThan(0);
    await expectIconButtons([page.getByRole("button", { name: "Back" }), editorClose], centreY);

    // A group's settings panel keeps its close button in the same place too.
    await page.goto(`/app/g/${group.id}`);
    await pill.click();
    await expect(panelClose).toBeVisible();
    await scrollPanel(panelClose, "top");
    await expectIconButtons([panelClose], centreY);
    await scrollPanel(panelClose, "bottom");
    await expectIconButtons([panelClose], centreY);
  });
}

test("the mobile chat header keeps its buttons 36px on one line", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  const botId = await setUp(page, false);
  await rpc(page, "bots/update", {
    botId,
    name: "A bot with a very long name that has to be shortened to fit",
  });
  await page.reload();

  const pill = page.getByTestId("bot-settings-trigger");
  await expect(pill).toBeVisible();
  const centreY = (await box(pill)).centreY;
  await expectIconButtons(
    [
      page.getByRole("button", { name: "Open navigation" }),
      page.getByTestId("call-button"),
      page.getByRole("button", { name: "Meetings" }),
    ],
    centreY,
  );
  const header = await page.getByTestId("chat-header").boundingBox();
  expect(header?.height).toBeLessThanOrEqual(62);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBe(0);
});
