import type { Route } from "@playwright/test";
import { expect, test } from "@playwright/test";
import {
  captureScreenshot,
  chooseOption,
  completeOnboarding,
  openUserSettings,
  signup,
} from "../helpers/helpers";

// This server names no credential provider, so the settings reads answer as one that does.
const ORIGIN = "http://gateway.example.test:8080";
const syncedAt = new Date(Date.now() - 5 * 60_000).toISOString();
const status = {
  available: true,
  origins: [ORIGIN],
  connections: [
    {
      id: "conn-home",
      label: "Home vault",
      origin: ORIGIN,
      paired: true,
      allowed: true,
      createdAt: syncedAt,
      syncedAt,
      items: [
        {
          id: "a".repeat(26),
          title: "Bank",
          urls: ["https://bank.example.test/login", "https://app.bank.example.test"],
          fields: [
            { label: "Username", hidden: false },
            { label: "Password", hidden: true },
          ],
          revision: 1,
        },
      ],
    },
  ],
};
const answer = (json: unknown) => (route: Route) => route.fulfill({ json: { json } });

test("shows a connected credential provider in the vault and offers a login from it", async ({
  page,
}, testInfo) => {
  await page.route("**/rpc/credentialProviders/status", answer(status));
  await page.route("**/rpc/credentialProviders/logins", answer([]));
  await signup(page, `providers-${Date.now()}@rakazo.test`, "password12", "Provider Owner");
  await completeOnboarding(page);
  const settings = await openUserSettings(page, "vault");
  const vault = settings.getByTestId("vault");

  const provider = vault.getByTestId("credential-provider");
  await expect(provider).toHaveCount(1);
  await expect(provider.getByText("Home vault", { exact: true })).toBeVisible();
  await expect(provider.getByTestId("credential-provider-state")).toContainText("Last synced");
  await expect(provider.getByTestId("credential-provider-refresh")).toBeVisible();
  await captureScreenshot(page, testInfo, "vault-credential-providers");

  await vault.getByTestId("vault-new").click();
  await page.getByTestId("vault-new-provider-login").click();
  const form = vault.getByTestId("vault-provider-login-new");
  await expect(form).toBeVisible();
  await expect(form.getByTestId("vault-provider-item")).toContainText("Bank");
  await expect(form.getByTestId("vault-provider-site")).toContainText("https://bank.example.test");
  await captureScreenshot(page, testInfo, "vault-provider-login-new");
});

test("sends a new login to a credential provider and waits for its approval there", async ({
  page,
}, testInfo) => {
  const pending = {
    requestId: "A".repeat(22),
    connectionId: "conn-home",
    title: "shop.example.test",
    site: "https://shop.example.test",
    state: "pending",
    code: "ab3k7qzp",
    expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    login: null,
  };
  let sent = false;
  await page.route("**/rpc/credentialProviders/status", answer(status));
  await page.route("**/rpc/credentialProviders/logins", answer([]));
  await page.route(
    "**/rpc/credentialProviders/saveTargets",
    answer({ providers: [{ connectionId: "conn-home", label: "Home vault" }], bots: [] }),
  );
  await page.route("**/rpc/credentialProviders/saves", (route) =>
    answer(sent ? [pending] : [])(route),
  );
  await page.route("**/rpc/credentialProviders/saveStatus", answer(pending));
  await page.route("**/rpc/credentialProviders/requestSave", (route) => {
    sent = true;
    return answer(pending)(route);
  });
  await signup(page, `provider-save-${Date.now()}@rakazo.test`, "password12", "Provider Owner");
  await completeOnboarding(page);
  const settings = await openUserSettings(page, "vault");
  const vault = settings.getByTestId("vault");
  const editor = page.getByTestId("vault-editor");

  await vault.getByTestId("vault-new").click();
  await page.getByTestId("vault-new-login").click();
  await chooseOption(editor.getByLabel("Save in", { exact: true }), "Home vault");
  await editor.getByLabel("Site", { exact: true }).fill("https://shop.example.test");
  const values = editor.getByTestId("login-field").locator("input:not([aria-label='Label'])");
  await values.nth(0).fill("alex@example.test");
  await values.nth(1).fill("fake-password-0001");
  await expect(editor.getByLabel("Bot", { exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "vault-provider-save-new");

  await editor.getByRole("button", { name: "Send to Home vault", exact: true }).click();
  const waiting = vault.getByTestId("vault-save-page");
  await expect(waiting).toHaveAttribute("data-state", "pending");
  await expect(waiting.getByTestId("vault-save-code")).toHaveText("Request ab3k7qzp");
  await captureScreenshot(page, testInfo, "vault-provider-save-pending");

  await waiting.getByRole("button", { name: "Back", exact: true }).click();
  await expect(vault.getByTestId("vault-waiting-save")).toContainText(
    "Waiting for approval in Home vault",
  );
});
