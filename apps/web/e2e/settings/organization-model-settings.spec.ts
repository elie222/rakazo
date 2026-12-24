import { expect, test } from "@playwright/test";
import type { OrganizationList } from "@rakazo/contracts";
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
  const { organizations } = await rpc<OrganizationList>(page, "organizations/list", {});
  await expect(page.getByRole("button", { name: "Add provider" })).toBeVisible();
  const allowPersonalModels = (allowed: boolean) =>
    rpc(page, "organizations/setPolicy", {
      organizationId: organizations[0]!.id,
      key: "allowPersonalModels",
      allowed,
    });
  await allowPersonalModels(false);
  await expect(
    page.getByText("Your organization doesn't allow personal model connections."),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Add provider" })).toHaveCount(0);
  await captureScreenshot(page, testInfo, "personal-models-off");
  await allowPersonalModels(true);
  await openUserSettings(page, "organization");
  await page.getByTestId("organization-settings").getByRole("button", { name: "Models" }).click();
  await expect(page.getByTestId("organization-models")).toContainText("Team model");
  await captureScreenshot(page, testInfo, "organization-models");
});
