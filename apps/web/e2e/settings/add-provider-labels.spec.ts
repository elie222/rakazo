import { expect, test } from "@playwright/test";
import {
  captureScreenshot,
  completeOnboarding,
  openUserSettings,
  signup,
} from "../helpers/helpers";

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("adds a custom compatible server separately from hosted presets", async ({
  page,
}, testInfo) => {
  await signup(page, `provider-labels-${Date.now()}@rakazo.test`, "password12", "Provider labels");
  await completeOnboarding(page);
  await page.route("**/rpc/models/list", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      json: Array<{ provider: string } & Record<string, unknown>>;
    };
    const compatible = body.json.find((entry) => entry.provider === "openai-compatible");
    if (!compatible) throw new Error("Missing compatible catalog entry");
    const others = Array.from({ length: 7 }, (_, index) => ({
      provider: `fixture-${index}`,
      providerName: `Zeta ${index + 1}`,
      id: `model-${index}`,
      label: `Model ${index + 1}`,
      billing: "API key",
    }));
    await route.fulfill({
      response,
      json: {
        ...body,
        json: [
          {
            ...compatible,
            id: "hosted-model",
            label: "Hosted model",
            providerName: "Concentrate AI",
            placeholder: false,
            live: true,
            managed: true,
          },
          {
            provider: "deepseek",
            providerName: "DeepSeek",
            id: "deepseek-chat",
            label: "DeepSeek Chat",
            billing: "API key",
          },
          ...others,
        ],
      },
    });
  });
  await page.reload();
  await openUserSettings(page, "models");
  await page.getByRole("button", { name: "Add provider", exact: true }).click();

  const list = page.getByRole("listbox");
  const generic = list.getByRole("option", { name: "OpenAI-compatible", exact: true });
  const concentrate = list.getByRole("option", { name: "Concentrate AI", exact: true });
  await expect(generic).toHaveCount(1);
  await expect(concentrate).toHaveCount(1);
  await expect(generic).toBeInViewport();
  await expect(concentrate).toBeInViewport();
  for (const name of ["DeepInfra", "Ollama Cloud", "DeepSeek"])
    await expect(list.getByRole("option", { name, exact: true })).toHaveCount(1);
  await captureScreenshot(page, testInfo, "add-provider-compatible-labels");

  const search = page.getByRole("combobox", { name: "Add provider", exact: true });
  await search.fill("compatible");
  await expect(list.getByRole("option")).toHaveText(["OpenAI-compatible"]);
  await generic.click();
  await expect(page.getByLabel("OpenAI-compatible server URL", { exact: true })).toHaveValue("");
  await expect(page.getByText("Connect OpenAI-compatible", { exact: true })).toBeVisible();
});
