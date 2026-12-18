import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, signup } from "../helpers/helpers";

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "wait" });
});

test("Slack Connect shows each bot's Space", async ({ page }, testInfo) => {
  const fixture = (json: unknown) => ({
    contentType: "application/json",
    body: JSON.stringify({ json }),
  });

  await page.route("**/rpc/messaging/status", (route) =>
    route.fulfill(
      fixture({ enabled: true, providers: ["slack"], identities: [], openSignup: false }),
    ),
  );
  await page.route("**/rpc/messaging/installations/list", (route) =>
    route.fulfill(
      fixture({
        available: true,
        installations: [],
        bots: [
          { id: "bot-chief", name: "Chief", spaceName: "Personal" },
          { id: "bot-scout", name: "Scout", spaceName: "Work" },
        ],
        personalLinkAvailable: false,
      }),
    ),
  );
  await page.route("**/rpc/messaging/channels/list", (route) => route.fulfill(fixture([])));
  await page.route("**/rpc/messaging/connections/list", (route) => route.fulfill(fixture([])));

  const stamp = Date.now();
  const name = `Slack setup ${stamp}`;
  await signup(page, `slack-bot-spaces-${stamp}@rakazo.test`, "password12", name);
  await completeOnboarding(page);
  await page.getByRole("button", { name: new RegExp(name) }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByTestId("settings-nav-messaging").click();
  await page
    .getByTestId("messaging-settings")
    .getByRole("button", { name: "Connect Slack", exact: true })
    .click();

  await expect(
    page.getByRole("menuitem", { name: /^Chief/ }).getByText("Personal", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("menuitem", { name: /^Scout/ }).getByText("Work", { exact: true }),
  ).toBeVisible();
  await captureScreenshot(page, testInfo, "messaging-slack-bot-menu-spaces");
});
