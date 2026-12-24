import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, signup } from "../helpers/helpers";

// Kept out of run-failure.spec.ts, which pull-request CI skips, so pull requests capture these banners.
for (const [name, details, summary] of [
  [
    "unusable-answer",
    "Unhandled stop reason: MALFORMED_RESPONSE",
    "The model returned an unusable response. Try again.",
  ],
  [
    "model-overload",
    '503: {"message":"Service temporarily overloaded"}',
    "Your model provider is overloaded right now. Try again in a moment.",
  ],
] as const) {
  test(`${name} offers Try again beside Choose a model`, async ({ page }, testInfo) => {
    await signup(page, `${name}-${Date.now()}@rakazo.test`, "password12", "Unusable Answer");
    await completeOnboarding(page);
    await page.route("**/rpc/threads/get", async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as {
        json?: { run?: { status: string; error: string | null; retryable?: boolean } };
      };
      const run = body.json?.run;
      if (run?.status === "failed") {
        run.error = details;
        run.retryable = true;
      }
      await route.fulfill({ response, json: body });
    });

    await page.getByPlaceholder(/^Message /).fill("fail this run");
    await page.getByRole("button", { name: "Send" }).click();
    const error = page.getByTestId("composer-error");
    await expect(error).toContainText(summary, {
      timeout: 30_000,
    });
    const chooseModel = error.getByTestId("composer-error-action");
    await expect(chooseModel).toBeVisible();
    await expect(chooseModel).toHaveText("Choose a model");
    const retry = error.getByTestId("composer-error-retry");
    await expect(retry).toBeVisible();
    await expect(retry).toHaveText("Try again");
    await captureScreenshot(page, testInfo, `${name}-offers-retry-and-model`);
  });
}

test("a reply stopped by an expired sign-in leads to signing in again", async ({
  page,
}, testInfo) => {
  await signup(page, `signed-out-${Date.now()}@rakazo.test`, "password12", "Signed Out");
  await completeOnboarding(page);
  await page.route("**/rpc/models/credentials", (route) =>
    route.fulfill({
      json: {
        json: [
          {
            id: "cred-claude",
            provider: "anthropic",
            label: "Anthropic",
            hasKey: false,
            isDefault: true,
            authKind: "oauth",
            reconnectRequired: true,
          },
        ],
      },
    }),
  );
  await page.getByPlaceholder(/^Message /).fill("fail this run, signed out");
  await page.getByRole("button", { name: "Send" }).click();
  const error = page.getByTestId("composer-error");
  await expect(error).toContainText("Your Claude subscription sign-in expired.", {
    timeout: 30_000,
  });
  await captureScreenshot(page, testInfo, "run-error-sign-in-expired");
  await error.getByRole("button", { name: "Sign in again" }).click();
  await expect(
    page.getByTestId("model-provider-page").getByRole("button", { name: "Sign in again" }),
  ).toBeVisible();
});

test("warns before a subscription sign-in expires and opens it to renew", async ({
  page,
}, testInfo) => {
  await signup(page, `expiring-${Date.now()}@rakazo.test`, "password12", "Expiring");
  await completeOnboarding(page);
  const expiresAt = new Date(Date.now() + 3.5 * 24 * 60 * 60 * 1000).toISOString();
  await page.route("**/rpc/models/credentials", (route) =>
    route.fulfill({
      json: {
        json: [
          {
            id: "cred-claude",
            provider: "anthropic",
            label: "Anthropic",
            hasKey: false,
            isDefault: true,
            authKind: "oauth",
            signInExpiresAt: expiresAt,
          },
        ],
      },
    }),
  );
  await page.reload();
  const notice = page.getByTestId("composer-sign-in-expiring");
  await expect(notice).toContainText("Your Claude subscription sign-in ends in 3 days.", {
    timeout: 30_000,
  });
  await captureScreenshot(page, testInfo, "sign-in-expiring-soon");
  await notice.getByRole("button", { name: "Sign in again" }).click();
  const providerPage = page.getByTestId("model-provider-page");
  await expect(providerPage).toContainText("Your sign-in ends in 3 days.");
  await expect(providerPage.getByRole("button", { name: "Sign in again" })).toBeVisible();
});
