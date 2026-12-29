import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import {
  captureScreenshot,
  completeOnboarding,
  openBotPanel,
  openUserSettings,
  rpc,
  signup,
} from "../helpers/helpers";

const model = "e2e-long-model-name-for-composer-layout";

async function selectLongModel(page: Page) {
  await signup(
    page,
    `composer-layout-${randomUUID()}@rakazo.test`,
    "password12",
    "Composer Layout",
  );
  await completeOnboarding(page);
  await page.goto("/app");
  await page.waitForURL(/\/app\/[^/]+$/);
  const botId = new URL(page.url()).pathname.split("/").at(-1)!;
  const bots = await rpc<{ id: string }[]>(page, "bots/list", {});
  const bot = bots.find((row) => row.id === botId)!;
  const selection = { modelProvider: "openai", modelId: model };
  let selected = false;
  await page.route("**/rpc/bots/update", (route) => {
    expect(route.request().postDataJSON().json).toMatchObject({ botId, ...selection });
    selected = true;
    return route.fulfill({ json: { json: { ...bot, ...selection } } });
  });
  // Keep the fake save visible even when a roster refresh lands after the pick.
  await page.route(/\/rpc\/(bootstrap|spaces\/list)$/, async (route) => {
    const response = await route.fetch();
    if (!selected || !response.ok()) return route.fulfill({ response });
    const body = await response.json();
    const roster = body.json.current ?? body.json;
    for (const row of roster.bots) {
      if (row.id === botId) Object.assign(row, selection);
    }
    await route.fulfill({ response, json: body });
  });
  await page.route("**/rpc/models/credentials", (route) =>
    route.fulfill({
      json: {
        json: [
          {
            id: "cred-e2e",
            provider: "openai",
            label: "OpenAI",
            hasKey: true,
            isDefault: true,
            enabledModelIds: [model],
          },
        ],
      },
    }),
  );
  const settings = await openUserSettings(page);
  const toggle = settings.getByTestId("composer-model-picker-toggle");
  await toggle.click();
  // It turns on once saved; leaving sooner cancels the save.
  await expect(toggle).toBeChecked();
  await page.goto(`/app/${botId}`);
  const composer = page.getByTestId("composer-bar");
  const picker = composer.getByRole("button", { name: /^Model/ });
  await picker.click();
  await page.getByRole("option", { name: model }).click({ timeout: 10_000 });
  await expect(picker).toContainText(model);
  await expect(picker).toBeEnabled();
  return { composer, picker };
}

test("the composer fits between open sidebars", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1500, height: 700 });
  const { composer, picker } = await selectLongModel(page);
  await openBotPanel(page);
  await page.setViewportSize({ width: 1000, height: 700 });
  await expect(page.getByTestId("bots-sidebar")).toHaveCSS("width", "316px");
  await expect(page.getByTestId("side-panel")).toHaveCSS("width", "364px");

  const bar = (await composer.boundingBox())!;
  const controls = [
    composer.getByRole("combobox", { name: /^Message/ }),
    composer.getByRole("button", { name: "Attach file" }),
    picker,
    composer.getByRole("button", { name: "Hold to talk" }),
    composer.getByTestId("call-button"),
  ];
  const boxes = await Promise.all(
    controls.map(async (control) => {
      await expect(control).toBeVisible();
      return (await control.boundingBox())!;
    }),
  );
  for (const [index, box] of boxes.entries()) {
    expect(box.x).toBeGreaterThanOrEqual(bar.x);
    expect(box.x + box.width).toBeLessThanOrEqual(bar.x + bar.width);
    expect(box.y).toBeGreaterThanOrEqual(bar.y);
    expect(box.y + box.height).toBeLessThanOrEqual(bar.y + bar.height);
    for (const other of boxes.slice(0, index)) {
      const overlapX =
        Math.min(box.x + box.width, other.x + other.width) - Math.max(box.x, other.x);
      const overlapY =
        Math.min(box.y + box.height, other.y + other.height) - Math.max(box.y, other.y);
      expect(Math.min(overlapX, overlapY)).toBeLessThanOrEqual(0);
    }
  }
  await captureScreenshot(page, testInfo, "composer-between-sidebars");
});

test("the composer stays expanded with a long model label at phone width", async ({
  page,
}, testInfo) => {
  const { composer, picker } = await selectLongModel(page);
  await page.setViewportSize({ width: 360, height: 800 });
  await expect(picker).toContainText(model);

  const message = composer.getByRole("combobox", { name: /^Message/ });
  const draft = "Please summarize the notes from today";
  // Start with a wrapped draft, then edit near the one-line boundary.
  await message.fill(`${draft} and include the decisions we made at the end.`);
  await expect(composer).toHaveAttribute("data-expanded", "true");
  const withExtraWord = `${draft} briefly`;
  for (const value of [draft, withExtraWord, draft, withExtraWord, draft]) {
    await message.fill(value);
    const frames = await composer.evaluate(async (bar) => {
      const samples = [];
      for (let frame = 0; frame < 10; frame++) {
        await new Promise(requestAnimationFrame);
        samples.push(bar.getAttribute("data-expanded"));
      }
      return samples;
    });
    expect(frames).toEqual(Array(10).fill("true"));
  }

  await captureScreenshot(page, testInfo, "composer-long-model-label-phone");
});
