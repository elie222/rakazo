import { expect, test } from "@playwright/test";
import {
  captureScreenshot,
  chooseOption,
  completeOnboarding,
  openUserSettings,
  rpc,
  signup,
} from "../helpers/helpers";

test("choose and clear an organization model in settings", async ({ page }, testInfo) => {
  await signup(page, `organization-model-${Date.now()}@rakazo.test`, "password12", "Model Preview");
  await completeOnboarding(page);
  await rpc(page, "models/organizationConnections/create", {
    provider: "openrouter",
    modelId: "anthropic/claude-haiku-5.5",
    label: "Team model",
    apiKey: "fake-organization-api-key",
  });
  await openUserSettings(page, "models");
  const main = page.getByTestId("model-role-main");
  await chooseOption(main.getByRole("button").first(), "Team model");
  await expect(main.getByTestId("model-role-organization")).toContainText("Team model");
  await captureScreenshot(page, testInfo, "organization-model-selection");
  const [bot] = await rpc<Array<{ id: string }>>(page, "bots/list", {});
  const { runId } = await rpc<{ runId: string }>(page, "threads/send", {
    botId: bot!.id,
    text: "Check the organization model",
  });
  await expect
    .poll(async () => {
      const { runs } = await rpc<{ runs: Array<{ runId: string; status: string }> }>(
        page,
        "runs/list",
        { filter: "recent" },
      );
      return runs.find((run) => run.runId === runId)?.status;
    })
    .toBe("completed");
  await main.getByRole("button", { name: "Team model options" }).click();
  await page.getByRole("menuitem", { name: "Remove" }).click();
  await expect(main.getByTestId("model-role-organization")).toHaveCount(0);
  await openUserSettings(page, "organization");
  await page.getByTestId("organization-settings").getByRole("button", { name: "Models" }).click();
  const models = page.getByTestId("organization-models");
  await expect(models).toContainText("Team model");
  await captureScreenshot(page, testInfo, "organization-models");

  await models.getByRole("button", { name: "Add model" }).click();
  const provider = models.getByRole("combobox", { name: "Provider" });
  await chooseOption(provider, "OpenAI-compatible");
  const protocol = models.getByRole("combobox", { name: "Protocol" });
  await expect(protocol).toContainText("Chat Completions");
  await chooseOption(protocol, "Responses");
  await expect(protocol).toContainText("Responses");
  await captureScreenshot(page, testInfo, "organization-model-protocol");
  const url = models.getByLabel("Base URL");
  await url.fill("https://models.example.test/v1");
  await models.getByRole("button", { name: "Add header" }).click();
  const header = models.getByLabel("Header value");
  await models.getByLabel("Header name").fill("X-Workspace");
  await captureScreenshot(page, testInfo, "organization-model-headers");
  await header.fill("fake-header-value");
  const key = models.getByLabel("API key", { exact: true });
  await page.route("**/rpc/models/probeOpenAiCompatible", (route) => {
    expect(route.request().postDataJSON().json.scope).toBe("organization");
    return route.fulfill({
      json: { json: { models: ["team/chat"], modelLabels: { "team/chat": "Team Chat" } } },
    });
  });
  await key.fill("fake-compatible-key");
  await chooseOption(models.getByRole("button", { name: "Choose a model" }), "Team Chat");
  await captureScreenshot(page, testInfo, "organization-model-discovery");
  await url.fill("https://models.example.test/other/v1");
  await expect(models.getByLabel("Model ID")).toHaveValue("team/chat");
  await expect(header).toHaveCount(0);
  await expect(key).toHaveValue("");
  await key.fill("fake-compatible-key");
  await chooseOption(provider, "OpenRouter");
  await expect(protocol).toHaveCount(0);
  await expect(key).toHaveValue("");
  await chooseOption(provider, "OpenAI-compatible");
  await expect(protocol).toContainText("Chat Completions");
});
