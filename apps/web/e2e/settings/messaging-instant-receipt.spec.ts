import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, signup } from "../helpers/helpers";

test("a connected Slack workspace defaults to delayed reactions", async ({ page }, testInfo) => {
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
        installations: [
          {
            id: "install-test",
            provider: "slack",
            workspaceName: "Example workspace",
            botId: "bot-1",
          },
        ],
      }),
    ),
  );
  await page.route("**/rpc/messaging/channels/list", (route) => route.fulfill(fixture([])));
  await page.route("**/rpc/messaging/connections/list", (route) => route.fulfill(fixture([])));

  const stamp = Date.now();
  const name = `Messenger ${stamp}`;
  await signup(page, `messaging-${stamp}@rakazo.test`, "password12", name);
  await completeOnboarding(page);
  await page.getByRole("button", { name: new RegExp(name) }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByTestId("settings-nav-messaging").click();

  const messaging = page.getByTestId("messaging-settings");
  await expect(messaging.getByText("Example workspace", { exact: true })).toBeVisible();
  await messaging.getByRole("button", { name: "Options for Slack", exact: true }).click();
  const receipt = page.getByRole("menuitemcheckbox", { name: "React right away", exact: true });
  await expect(receipt).toBeVisible();
  await expect(receipt).not.toBeChecked();
  await captureScreenshot(page, testInfo, "messaging-slack-workspace-menu-pr");
});
