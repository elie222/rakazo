import { expect, test } from "@playwright/test";
import { captureScreenshot, signup } from "../helpers/helpers";

test.afterEach(async ({ page }) => {
  // Not "wait": a handler whose fulfill() lost a race to the route teardown never settles,
  // and "wait" would then hang the test to its timeout.
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("onboarding cannot continue with an empty or failed model catalog", async ({ page }) => {
  let unavailable: "empty" | "failed" = "empty";
  await page.route("**/rpc/me", async (route) => {
    // The reload below can cancel a profile read at any point while it is being rewritten.
    try {
      const response = await route.fetch();
      const body = (await response.json()) as { json: Record<string, unknown> };
      await route.fulfill({ response, json: { json: { ...body.json, needsModel: true } } });
    } catch {
      await route.abort().catch(() => {});
    }
  });
  await page.route("**/rpc/models/list", (route) =>
    unavailable === "failed" ? route.abort() : route.fulfill({ json: { json: [] } }),
  );
  const stamp = Date.now();
  await signup(page, `catalog-${stamp}@rakazo.test`, "password12", "Model setup");

  for (const next of ["empty", "failed"] as const) {
    if (next === "failed") {
      unavailable = next;
      await page.reload();
    }
    await expect(page.getByRole("heading", { name: "Connect a model" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Continue", exact: true })).toBeDisabled();
    await expect(page.getByRole("heading", { name: "Create your first bot" })).toHaveCount(0);
    await expect(page.getByRole("combobox", { name: "Message Chief" })).toHaveCount(0);
  }
});

test("hosted compatible providers appear in onboarding and require a key", async ({
  page,
}, testInfo) => {
  let classicModelPicker = false;
  await page.route("**/rpc/me", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { json: Record<string, unknown> };
    await route.fulfill({
      response,
      json: { json: { ...body.json, needsModel: true, classicModelPicker } },
    });
  });
  const probes: Array<{ baseUrl: string; apiKey?: string }> = [];
  await page.route("**/rpc/models/probeOpenAiCompatible", (route) => {
    probes.push(route.request().postDataJSON().json);
    return route.fulfill({ json: { json: { models: ["first-model", "second-model"] } } });
  });
  const stamp = Date.now();
  await signup(page, `hosted-models-${stamp}@rakazo.test`, "password12", "Model setup");
  await expect(page.getByRole("heading", { name: "Connect a model" })).toBeVisible();
  const moreProviders = page.getByRole("button", { name: "More providers", exact: true });
  await expect(moreProviders).toBeVisible();
  await captureScreenshot(page, testInfo, "picker-quick");
  await moreProviders.click();
  const providerPicker = page.getByRole("combobox", { name: "Provider" });
  const continueButton = page.getByRole("button", { name: "Continue", exact: true });
  const apiKey = page.getByLabel("API key", { exact: true });
  // Named for its choice once one is made.
  const models = page.getByRole("button", { name: /^(Models from server|Choose a model)$/ });
  await providerPicker.click();
  await page.getByRole("option", { name: "Concentrate AI", exact: true }).click();
  await expect(page.getByLabel("OpenAI-compatible server URL", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Find models", exact: true })).toHaveCount(0);
  await expect(models).toHaveText("Choose a model");
  expect(probes).toEqual([{ baseUrl: "https://api.concentrate.ai/v1", apiProtocol: "responses" }]);
  await expect(continueButton).toBeDisabled();
  await captureScreenshot(page, testInfo, "onboarding-concentrate");
  await apiKey.fill("fake-concentrate-key");
  await models.click();
  await page.getByText("second-model", { exact: true }).click();
  await expect(models).toHaveText("second-model");
  await expect(continueButton).toBeEnabled();

  await providerPicker.click();
  await page.getByRole("option", { name: "Ollama Cloud", exact: true }).click();
  await expect(page.getByLabel("OpenAI-compatible server URL", { exact: true })).toHaveCount(0);
  await expect(continueButton).toBeDisabled();
  await apiKey.fill("   ");
  await expect(continueButton).toBeDisabled();
  await apiKey.fill("fake-ollama-key");
  await expect(models).toHaveText("Choose a model");
  expect(probes.at(-1)).toMatchObject({
    baseUrl: "https://ollama.com/v1",
    apiKey: "fake-ollama-key",
  });
  await expect(continueButton).toBeDisabled();
  await models.click();
  await page.getByText("first-model", { exact: true }).click();
  await expect(continueButton).toBeEnabled();
  await apiKey.fill("");
  await expect(continueButton).toBeDisabled();

  // The same hosted provider must be reachable directly from the classic picker.
  classicModelPicker = true;
  await page.reload();
  await expect(providerPicker).toBeVisible();
  await expect(moreProviders).toHaveCount(0);
  await captureScreenshot(page, testInfo, "picker-classic");
  await providerPicker.click();
  await expect(page.getByRole("option", { name: "Concentrate AI", exact: true })).toBeVisible();
});

test("a rejected key can be skipped with starter credits", async ({ page }, testInfo) => {
  await page.route("**/rpc/me", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({
      response,
      json: {
        json: {
          ...body.json,
          needsSignupSurvey: false,
          needsModel: false,
          starterCredits: true,
          classicModelPicker: false,
        },
      },
    });
  });
  await page.route("**/rpc/models/connect", (route) =>
    route.fulfill({
      status: 400,
      json: {
        json: {
          code: "BAD_REQUEST",
          status: 400,
          defined: false,
          message: "Your model provider rejected the API key. Check your connection settings.",
        },
      },
    }),
  );
  await signup(page, `starter-recovery-${Date.now()}@rakazo.test`, "password12", "Model setup");
  await page.getByRole("button", { name: "OpenAI API", exact: true }).click();
  await page.getByLabel("API key", { exact: true }).fill("fixture-key");
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  const fallback = page.getByRole("button", { name: "Try with Rakazo credits" });
  await expect(fallback).toBeVisible();
  await captureScreenshot(page, testInfo, "starter-credit-recovery");
  await fallback.click();
  await expect(page).toHaveURL(/\/app\//, { timeout: 20_000 });
});
