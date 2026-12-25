import type { Route } from "@playwright/test";
import { expect, test } from "@playwright/test";
import {
  captureScreenshot,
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
  tokenProviders: [{ id: "1password", label: "1Password" }],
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

  await vault.getByTestId("credential-provider-add").click();
  const connect = vault.getByTestId("credential-provider-connect");
  await expect(connect.getByLabel("Service account token")).toHaveAttribute("type", "password");
  await captureScreenshot(page, testInfo, "vault-service-account");
  await connect.getByRole("button", { name: "Cancel" }).click();

  await vault.getByTestId("vault-new").click();
  await page.getByTestId("vault-new-provider-login").click();
  const form = vault.getByTestId("vault-provider-login-new");
  await expect(form).toBeVisible();
  await expect(form.getByTestId("vault-provider-item")).toContainText("Bank");
  await expect(form.getByTestId("vault-provider-site")).toContainText("https://bank.example.test");
  await captureScreenshot(page, testInfo, "vault-provider-login-new");
});

test("chooses a shared collection and its bots before showing logins", async ({
  page,
}, testInfo) => {
  const choice = { id: "col-infra", name: "Ops / Infra" };
  let shared: unknown = { choices: [choice, { id: "col-billing", name: "Ops / Billing" }] };
  const connection = () => ({
    id: "conn-shared",
    label: "Bitwarden",
    origin: ORIGIN,
    paired: true,
    allowed: true,
    createdAt: syncedAt,
    syncedAt,
    sharing: shared,
    items: [],
  });
  await page.route("**/rpc/credentialProviders/status", (route) =>
    route.fulfill({
      json: { json: { available: true, origins: [ORIGIN], connections: [connection()] } },
    }),
  );
  await page.route("**/rpc/credentialProviders/logins", answer([]));
  await page.route("**/rpc/credentialProviders/sync", (route) => {
    shared = { selected: choice, bots: "any" };
    return route.fulfill({ json: { json: connection() } });
  });

  await signup(page, `providers-share-${Date.now()}@rakazo.test`, "password12", "Provider Owner");
  await completeOnboarding(page);
  const settings = await openUserSettings(page, "vault");
  const provider = settings.getByTestId("vault").getByTestId("credential-provider");
  await expect(provider).toHaveCount(1);
  await expect(provider.getByRole("button", { name: "Share logins" })).toBeDisabled();
  await captureScreenshot(page, testInfo, "vault-credential-provider-share-picker");

  await provider.getByRole("combobox", { name: "Collection" }).click();
  await page.getByRole("option", { name: "Ops / Infra" }).click();
  await provider.getByTestId("agent-access").click();
  await page.getByRole("menuitemcheckbox", { name: "All bots" }).click();
  await page.keyboard.press("Escape");
  await provider.getByRole("button", { name: "Share logins" }).click();

  await expect(provider.getByText("Ops / Infra")).toBeVisible();
  await expect(provider.getByText("All bots")).toBeVisible();
  await captureScreenshot(page, testInfo, "vault-credential-provider-shared");
});
