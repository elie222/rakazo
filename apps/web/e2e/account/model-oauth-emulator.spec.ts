import type { BrowserContext, Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { captureScreenshot, dismissOnboardingAppsIfShown, rpc, signup } from "../helpers/helpers";

const EMULATED_ORIGINS = [
  "https://claude.ai/**",
  "https://platform.claude.com/**",
  "https://auth.openai.com/**",
] as const;

type EmulatorStats = {
  anthropicCodesIssued: number;
  anthropicExchanges: number;
  anthropicRejectedExchanges: number;
  deviceCodesIssued: number;
  devicePolls: number;
  deviceExchanges: number;
};

type ModelCredentialSummary = {
  id: string;
  provider: string;
  label: string;
  authKind?: string;
  hasKey: boolean;
  isDefault: boolean;
};

function apiUrl() {
  const url = process.env.API_URL;
  if (!url) throw new Error("API_URL is required for OAuth emulator E2E tests");
  return url;
}

async function readEmulatorStats(page: Page): Promise<EmulatorStats> {
  const response = await page.request.get(`${apiUrl()}/__e2e/oauth-emulator/stats`);
  expect(response.ok()).toBe(true);
  return (await response.json()) as EmulatorStats;
}

/**
 * Routes only the external provider browser origins to the harness's local OAuth emulator.
 * All Rakazo RPCs (`beginOAuth`, `submitOAuthCode`, `completeOAuth`, `finishOAuth`) hit
 * the real API server and real Postgres database unmocked.
 */
async function attachOAuthEmulatorBrowserRoutes(context: BrowserContext) {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const endpoint = `${apiUrl()}/__e2e/oauth-emulator`;

  for (const pattern of EMULATED_ORIGINS) {
    await context.route(pattern, async (route) => {
      const request = route.request();
      const headers = new Headers(request.headers());
      headers.set("x-emulator-target-url", request.url());
      headers.delete("host");
      const postData = request.postDataBuffer();
      const response = await fetch(endpoint, {
        method: request.method(),
        headers,
        body: postData ? new Uint8Array(postData) : undefined,
        redirect: "manual",
      });
      const responseHeaders = Object.fromEntries(response.headers.entries());
      // Playwright's route.fulfill() does not re-enter context.route() on HTTP 3xx redirects,
      // which would let Chromium leave the emulator and hit the real host. Turn an emulator
      // redirect into a client-side navigation so Chromium navigates via context.route().
      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && location) {
        await route.fulfill({
          status: 200,
          contentType: "text/html; charset=utf-8",
          body: `<!doctype html><script>window.location.replace(${JSON.stringify(location)});</script>`,
        });
        return;
      }
      const body = Buffer.from(await response.arrayBuffer());
      await route.fulfill({
        status: response.status,
        headers: responseHeaders,
        body,
      });
    });
  }
}

/**
 * Forces onboarding to present the "Connect a model" step even under the scripted test
 * runtime, flipping back once the real `models/finishOAuth` RPC succeeds.
 */
async function requireOnboardingModelStep(page: Page) {
  let finished = false;
  page.on("response", (response) => {
    if (response.url().includes("/rpc/models/finishOAuth") && response.ok()) {
      finished = true;
    }
  });
  await page.route("**/rpc/me", async (route) => {
    try {
      const response = await route.fetch();
      const body = (await response.json()) as { json: Record<string, unknown> };
      body.json.needsModel = !finished;
      body.json.needsSignupSurvey = false;
      await route.fulfill({ response, json: body });
    } catch {
      await route.abort().catch(() => {});
    }
  });
}

test.afterEach(async ({ context, page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await context.unrouteAll({ behavior: "ignoreErrors" });
});

test("Claude subscription sign-in works end-to-end through the interactive OAuth emulator", async ({
  context,
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 740 });
  await attachOAuthEmulatorBrowserRoutes(context);
  await requireOnboardingModelStep(page);

  const before = await readEmulatorStats(page);
  const stamp = Date.now();
  await signup(page, `claude-oauth-${stamp}@rakazo.test`, "password12", "Claude OAuth");

  await expect(page.getByRole("heading", { name: "Connect a model" })).toBeVisible();
  await page.getByRole("button", { name: "Claude subscription", exact: true }).click();
  await page.getByRole("button", { name: "Sign in with Claude", exact: true }).click();

  const openLink = page.getByRole("link", { name: "Open claude.ai" });
  await expect(openLink).toBeVisible();
  await expect(openLink).toHaveAttribute("href", /^https:\/\/claude\.ai\/oauth\/authorize\?/);

  const codeInput = page.getByRole("textbox", { name: "Code from claude.ai" });
  await expect(codeInput).toBeInViewport({ ratio: 1 });
  await captureScreenshot(page, testInfo, "claude-onboarding-step");

  // Open the emulated provider tab, approve a synthetic account, and copy the one-time code.
  const [providerTab] = await Promise.all([page.waitForEvent("popup"), openLink.click()]);
  await expect(providerTab.getByRole("note")).toContainText("TEST EMULATOR");
  await expect(providerTab.getByRole("heading", { name: "Authorize Claude" })).toBeVisible();
  await captureScreenshot(providerTab, testInfo, "claude-emulator-authorize");

  await providerTab.getByLabel("Synthetic test account").selectOption("syn-claude-max");
  await providerTab.getByRole("button", { name: "Authorize", exact: true }).click();

  await expect(providerTab).toHaveURL(/^https:\/\/platform\.claude\.com\/oauth\/code\/callback\?/);
  await expect(
    providerTab.getByRole("heading", { name: "Copy your authorization code" }),
  ).toBeVisible();

  const copyButton = providerTab.getByRole("button", { name: "Copy code", exact: true });
  await copyButton.click();
  await expect(providerTab.getByRole("button", { name: "Copied", exact: true })).toBeVisible();
  await captureScreenshot(providerTab, testInfo, "claude-emulator-copy-code");
  await providerTab.close();

  // Return to Rakazo, paste from the real browser clipboard, and submit.
  await page.bringToFront();
  await codeInput.click();
  await page.keyboard.press("ControlOrMeta+V");
  await expect(codeInput).toHaveValue(/^syn_code_[^#]+#.+$/);
  await page.getByRole("button", { name: "Submit", exact: true }).click();

  await dismissOnboardingAppsIfShown(page);
  await expect(page).toHaveURL(/\/app\//, { timeout: 20_000 });

  // Verify the real backend exchanged the code and persisted an anthropic OAuth credential.
  const after = await readEmulatorStats(page);
  expect(after.anthropicCodesIssued).toBeGreaterThan(before.anthropicCodesIssued);
  expect(after.anthropicExchanges).toBeGreaterThan(before.anthropicExchanges);

  const credentials = await rpc<ModelCredentialSummary[]>(page, "models/credentials", {});
  expect(credentials).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        provider: "anthropic",
        authKind: "oauth",
        isDefault: true,
      }),
    ]),
  );
});

test("Claude sign-in recovers after denial and an invalid code using Start over", async ({
  context,
  page,
}) => {
  await attachOAuthEmulatorBrowserRoutes(context);
  await requireOnboardingModelStep(page);

  const stamp = Date.now();
  await signup(page, `claude-recover-${stamp}@rakazo.test`, "password12", "Claude Recover");

  await page.getByRole("button", { name: "Claude subscription", exact: true }).click();
  await page.getByRole("button", { name: "Sign in with Claude", exact: true }).click();

  // First attempt: user denies in the provider tab, then pastes a bogus code.
  const [deniedTab] = await Promise.all([
    page.waitForEvent("popup"),
    page.getByRole("link", { name: "Open claude.ai" }).click(),
  ]);
  await deniedTab.getByRole("button", { name: "Deny", exact: true }).click();
  await expect(deniedTab.getByRole("heading", { name: "Sign-in cancelled" })).toBeVisible();
  await deniedTab.close();

  await page.bringToFront();
  await page.getByRole("textbox", { name: "Code from claude.ai" }).fill("syn_code_invalid");
  await page.getByRole("button", { name: "Submit", exact: true }).click();
  await expect(page.getByRole("alert")).toBeVisible();

  // Restart the sign-in explicitly and complete it cleanly.
  await page.getByRole("button", { name: "Sign in with Claude", exact: true }).click();
  const [approvedTab] = await Promise.all([
    page.waitForEvent("popup"),
    page.getByRole("link", { name: "Open claude.ai" }).click(),
  ]);
  await approvedTab.getByRole("button", { name: "Authorize", exact: true }).click();
  await approvedTab.getByRole("button", { name: "Copy code", exact: true }).click();
  await expect(approvedTab.getByRole("button", { name: "Copied", exact: true })).toBeVisible();
  await approvedTab.close();

  await page.bringToFront();
  const retryInput = page.getByRole("textbox", { name: "Code from claude.ai" });
  await retryInput.click();
  await page.keyboard.press("ControlOrMeta+V");
  await expect(retryInput).toHaveValue(/^syn_code_[^#]+#.+$/);
  await page.getByRole("button", { name: "Submit", exact: true }).click();

  await dismissOnboardingAppsIfShown(page);
  await expect(page).toHaveURL(/\/app\//, { timeout: 20_000 });
});

test("ChatGPT device-code sign-in works end-to-end through the interactive OAuth emulator", async ({
  context,
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 740 });
  await attachOAuthEmulatorBrowserRoutes(context);
  await requireOnboardingModelStep(page);

  const before = await readEmulatorStats(page);
  const stamp = Date.now();
  await signup(page, `chatgpt-oauth-${stamp}@rakazo.test`, "password12", "ChatGPT OAuth");

  await page.getByRole("button", { name: "Sign in with ChatGPT", exact: true }).click();
  await page.getByRole("button", { name: "Get code", exact: true }).click();

  const copyAndOpen = page.getByRole("link", { name: "Copy code and open" });
  await expect(copyAndOpen).toBeVisible();
  await expect(copyAndOpen).toHaveAttribute("href", "https://auth.openai.com/codex/device");

  const [deviceTab] = await Promise.all([page.waitForEvent("popup"), copyAndOpen.click()]);
  await expect(deviceTab.getByRole("note")).toContainText("TEST EMULATOR");
  await expect(deviceTab.getByRole("heading", { name: "Approve sign-in code" })).toBeVisible();

  const codeField = deviceTab.getByLabel("Device code", { exact: true });
  await codeField.click();
  await deviceTab.keyboard.press("ControlOrMeta+V");
  await expect(codeField).toHaveValue(/^[A-Z0-9]{4}-[A-Z0-9]{5}$/);
  await captureScreenshot(deviceTab, testInfo, "chatgpt-emulator-device-code");

  await deviceTab.getByRole("button", { name: "Approve", exact: true }).click();
  await expect(deviceTab.getByRole("heading", { name: "Device approved" })).toBeVisible();
  await deviceTab.close();

  await page.bringToFront();
  await dismissOnboardingAppsIfShown(page);
  await expect(page).toHaveURL(/\/app\//, { timeout: 20_000 });

  const after = await readEmulatorStats(page);
  expect(after.deviceCodesIssued).toBeGreaterThan(before.deviceCodesIssued);
  expect(after.deviceExchanges).toBeGreaterThan(before.deviceExchanges);

  const credentials = await rpc<ModelCredentialSummary[]>(page, "models/credentials", {});
  expect(credentials).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        provider: "openai-codex",
        label: "chatgpt-plus-test@synthetic.invalid",
        authKind: "oauth",
        isDefault: true,
      }),
    ]),
  );
});
