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

test("the composer fits between open sidebars", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1500, height: 700 });
  await signup(
    page,
    `composer-layout-${Date.now()}@autobots.test`,
    "password12",
    "Composer Layout",
  );
  await completeOnboarding(page);
  await page.goto("/app");
  await page.waitForURL(/\/app\/[^/]+$/);
  const botId = new URL(page.url()).pathname.split("/").at(-1)!;
  const bots = await rpc<{ id: string }[]>(page, "bots/list", {});
  const bot = bots.find((row) => row.id === botId)!;
  await page.route("**/rpc/bots/update", (route) =>
    route.fulfill({ json: { json: { ...bot, modelProvider: "openai", modelId: model } } }),
  );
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
  await settings.getByTestId("composer-model-picker-toggle").click();
  await page.goto(`/app/${botId}`);
  await openBotPanel(page);
  const composer = page.getByTestId("composer-bar");
  const picker = composer.getByRole("button", { name: /^Model/ });
  await picker.click();
  await page.getByRole("option", { name: model }).click({ timeout: 10_000 });
  await expect(picker).toContainText(model);
  await page.setViewportSize({ width: 1000, height: 700 });
  await expect(page.getByTestId("bots-sidebar")).toHaveCSS("width", "316px");
  await expect(page.getByTestId("side-panel")).toHaveCSS("width", "364px");

  const bar = (await composer.boundingBox())!;
  const controls = [
    composer.getByRole("combobox", { name: /^Message/ }),
    composer.getByRole("button", { name: "Attach file" }),
    picker,
    composer.getByRole("button", { name: "Hold to talk" }),
    composer.getByRole("button", { name: "Send", exact: true }),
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
