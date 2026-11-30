import type { Locator, Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { activeBotId, completeOnboarding, rpc, signup } from "../helpers/helpers";

async function box(locator: Locator) {
  const rect = await locator.boundingBox();
  if (!rect) throw new Error("control is not visible");
  return { centreY: rect.y + rect.height / 2, width: rect.width, height: rect.height };
}

async function scrollPanel(page: Page, to: "top" | "bottom") {
  await page
    .locator(".rk-scroll")
    .filter({ has: page.getByRole("button", { name: "Close panel" }) })
    .evaluate((element, target) => {
      element.scrollTo(0, target === "top" ? 0 : element.scrollHeight);
    }, to);
}

for (const shell of [false, true]) {
  test(`top row buttons share one centre line and size${shell ? " in the desktop shell" : ""}`, async ({
    page,
  }) => {
    // Short enough that the open panel scrolls.
    await page.setViewportSize({ width: 1280, height: 420 });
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
    const second = await rpc<{ id: string }>(page, "bots/create", {
      name: "Second",
      computerMode: "team",
    });
    const group = await rpc<{ id: string }>(page, "groups/create", {
      name: "Review room",
      botIds: [botId, second.id],
    });
    await page.reload();

    await page.getByTestId("bot-settings-trigger").click();
    const panelMore = page.getByRole("button", { name: "More actions" });
    await expect(panelMore).toBeVisible();

    const iconButtons = [
      page.getByTestId("minimize-bots-sidebar"),
      page.getByTestId("sidebar-search-trigger"),
      page.getByRole("button", { name: "Activity" }),
      page.getByTestId("create-menu-trigger"),
      page.getByTestId("call-button"),
      panelMore,
      page.getByRole("button", { name: "Close panel" }),
    ];
    const boxes = await Promise.all(iconButtons.map(box));
    const pill = await box(page.getByTestId("bot-settings-trigger"));
    for (const control of boxes) {
      expect(control.centreY).toBe(pill.centreY);
      expect({ width: control.width, height: control.height }).toEqual({ width: 32, height: 32 });
    }

    const scroller = page
      .locator(".rk-scroll")
      .filter({ has: page.getByRole("button", { name: "Close panel" }) });
    const overflow = await scroller.evaluate(
      (element) => element.scrollHeight - element.clientHeight,
    );
    expect(overflow).toBeGreaterThan(0);
    await scrollPanel(page, "bottom");
    expect((await box(panelMore)).centreY).toBe(pill.centreY);
    expect((await box(page.getByRole("button", { name: "Close panel" }))).centreY).toBe(
      pill.centreY,
    );

    // A group's settings panel keeps its close button in the same place too.
    await page.goto(`/app/g/${group.id}`);
    await page.getByTestId("bot-settings-trigger").click();
    const close = page.getByRole("button", { name: "Close panel" });
    await expect(close).toBeVisible();
    await scrollPanel(page, "top");
    const top = await box(close);
    expect(top.centreY).toBe(pill.centreY);
    await scrollPanel(page, "bottom");
    expect((await box(close)).centreY).toBe(top.centreY);
  });
}
