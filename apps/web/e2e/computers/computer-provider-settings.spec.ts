import { randomUUID } from "node:crypto";
import type { Route } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { computerProviderDescriptors } from "../../../../packages/adapters/src/providers/computer/fake/fake-computer-settings.test-support";
import {
  captureScreenshot,
  chooseOption,
  completeOnboarding,
  openUserSettings,
  signup,
} from "../helpers/helpers";

async function adminComputers(route: Route) {
  const response = await route.fetch();
  const body = (await response.json()) as { json?: Record<string, unknown> };
  const me = (body.json?.me ?? body.json) as Record<string, unknown> | undefined;
  if (me) {
    me.sandboxProvider = "docker";
    me.isAdmin = true;
    me.computerSettingsEnabled = true;
  }
  await route.fulfill({ response, json: body });
}

test("an admin selects a computer provider and sees its fields", async ({ page }, testInfo) => {
  await signup(
    page,
    `computer-settings-${randomUUID()}@rakazo.test`,
    "password12",
    "Computer settings",
  );
  await completeOnboarding(page);
  await page.route("**/rpc/me", adminComputers);
  await page.route("**/rpc/bootstrap", adminComputers);
  await page.route(/\/rpc\/computerProvider\/get(\?|$)/, (route) =>
    route.fulfill({
      json: {
        json: {
          provider: "default",
          defaultProvider: "docker",
          providers: computerProviderDescriptors(),
          values: {},
          savedSecrets: {},
          signedIn: null,
        },
      },
    }),
  );
  await page.route(/\/rpc\/computerProvider\/account\/get(\?|$)/, (route) =>
    route.fulfill({
      json: {
        json: {
          provider: "default",
          defaultProvider: "docker",
          providers: computerProviderDescriptors(true, (id) => id === "test-sign-in"),
          values: {},
          savedSecrets: {},
          signedIn: null,
        },
      },
    }),
  );
  await page.route(/\/rpc\/cloudAccounts\/list(\?|$)/, (route) =>
    route.fulfill({
      json: {
        json: [
          {
            id: "test-cloud",
            name: "Test cloud",
            keyPlaceholder: "test_…",
            connected: false,
            inUse: false,
            replaces: [],
          },
        ],
      },
    }),
  );
  await page.goto("/admin/defaults");
  const cloud = page.getByTestId("cloud-accounts");
  await cloud.getByRole("button", { name: "Connect" }).click();
  await expect(cloud.getByLabel("API token")).toHaveAttribute("placeholder", "test_…");
  await captureScreenshot(page, testInfo, "cloud-account-settings");
  const form = page
    .getByTestId("deployment-computer-settings")
    .getByTestId("computer-provider-settings");
  await chooseOption(form.getByLabel("Everyone's computers run on"), "Test desktop");
  await form.getByLabel("Desktop ID").fill("ecd-example");
  await form.getByLabel("End user ID").fill("example-user");
  await form.getByLabel("Region").fill("cn-hangzhou");
  await form.getByLabel("Gateway URL").fill("https://gateway.example.com/mcp");
  await expect(form.getByLabel("Access key secret")).toHaveAttribute("type", "password");
  await captureScreenshot(page, testInfo, "computer-provider-settings");
  await chooseOption(form.getByLabel("Everyone's computers run on"), "Test cloud");
  await expect(form.getByLabel("API key")).toBeVisible();
  await expect(form.getByLabel("Desktop ID")).toHaveCount(0);

  // An account connects a provider that offers sign-in by signing in, not by pasting keys.
  await page.goto("/app");
  const settings = await openUserSettings(page, "computer");
  // Admins use settings as everyone else does: only their own choice is there.
  const mine = settings.getByTestId("computer-provider-settings");
  await expect(mine.getByLabel("Provider")).toHaveText("Built-in");
  await expect(settings.getByTestId("computer-devices")).toBeVisible();
  await captureScreenshot(page, testInfo, "computers-built-in");
  // A provider that takes keys shows its fields under the row.
  await chooseOption(mine.getByLabel("Provider"), "Test desktop");
  await expect(mine.getByLabel("Desktop ID")).toBeVisible();
  await captureScreenshot(page, testInfo, "computers-key-provider");
  await chooseOption(mine.getByLabel("Provider"), "Test sign-in");
  await expect(mine.getByRole("button", { name: "Sign in to Test sign-in" })).toBeVisible();
  await expect(mine.getByLabel("API key")).toHaveCount(0);
  await captureScreenshot(page, testInfo, "computer-provider-sign-in");
});

test("an account signed in to its provider sees it connected and can disconnect", async ({
  page,
}, testInfo) => {
  await signup(page, `computer-connected-${randomUUID()}@rakazo.test`, "password12", "Connected");
  await completeOnboarding(page);
  await page.route("**/rpc/me", adminComputers);
  await page.route("**/rpc/bootstrap", adminComputers);
  const providers = computerProviderDescriptors(true, (id) => id === "test-sign-in");
  await page.route(/\/rpc\/computerProvider\/get(\?|$)/, (route) =>
    route.fulfill({
      json: {
        json: {
          provider: "default",
          defaultProvider: "docker",
          providers,
          values: {},
          savedSecrets: {},
          signedIn: null,
        },
      },
    }),
  );
  await page.route(/\/rpc\/computerProvider\/account\/get(\?|$)/, (route) =>
    route.fulfill({
      json: {
        json: {
          provider: "test-sign-in",
          defaultProvider: "docker",
          providers,
          values: {},
          savedSecrets: {},
          signedIn: "active",
        },
      },
    }),
  );
  await page.route("**/rpc/cloudComputers/size/get", (route) =>
    route.fulfill({
      json: {
        json: {
          savedSize: "standard",
          size: "standard",
          available: ["standard", "large"],
          canManage: true,
        },
      },
    }),
  );
  await page.reload();
  const settings = await openUserSettings(page, "computer");
  const mine = settings.getByTestId("computer-provider-settings");
  await expect(mine.getByRole("button", { name: "Disconnect" })).toBeVisible();
  await expect(mine.getByRole("button", { name: /^Sign in/ })).toHaveCount(0);
  await expect(settings.getByRole("combobox", { name: "Size", exact: true })).toHaveText(
    "Standard",
  );
  await captureScreenshot(page, testInfo, "computer-provider-connected");
  await expect(mine.getByText("Runs on your Test sign-in account.")).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await captureScreenshot(page, testInfo, "computer-provider-connected-mobile");
});

for (const enabled of [undefined, false]) {
  test(`Computer settings stay hidden when the flag is ${enabled}`, async ({ page }, testInfo) => {
    await signup(page, `computer-hidden-${randomUUID()}@rakazo.test`, "password12", "Settings");
    await completeOnboarding(page);
    const disabledComputers = async (route: Route) => {
      const response = await route.fetch();
      const body = (await response.json()) as { json?: Record<string, unknown> };
      const me = (body.json?.me ?? body.json) as Record<string, unknown> | undefined;
      if (me) {
        me.sandboxProvider = "none";
        me.isAdmin = true;
        if (enabled === undefined) delete me.computerSettingsEnabled;
        else me.computerSettingsEnabled = enabled;
      }
      await route.fulfill({ response, json: body });
    };
    await page.route("**/rpc/me", disabledComputers);
    await page.route("**/rpc/bootstrap", disabledComputers);
    await page.reload();
    const settings = await openUserSettings(page);
    await expect(settings.getByTestId("settings-nav-computer")).toHaveCount(0);
    await captureScreenshot(page, testInfo, "computer-settings-hidden");
  });
}
