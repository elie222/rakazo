import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, rpc, signup } from "../helpers/helpers";

test("a Space owner limits what members can do from the Space's settings", async ({
  page,
}, testInfo) => {
  await signup(page, `policy-owner-${Date.now()}@rakazo.test`, "password12", "Ada Owner");
  await completeOnboarding(page);
  const team = await rpc<{ id: string }>(page, "spaces/create", { name: "Team" });
  const inTeam = { "x-rakazo-space-id": team.id };
  const policy = async (path: string, json?: unknown) =>
    page.request
      .post(`/rpc/spacePolicy/${path}`, { headers: inTeam, data: { json } })
      .then(
        async (response) => ((await response.json()) as { json: Record<string, unknown> }).json,
      );
  await policy("save", {
    model: null,
    membersCreateBots: false,
    membersChangeBots: true,
    allowedTools: [],
  });
  await page.reload();

  await page
    .locator("aside")
    .first()
    .getByRole("button", { name: "Settings for Team" })
    .press("Enter");
  const section = page.getByTestId("space-policy");
  await expect(section.getByRole("heading", { name: "Policies" })).toBeVisible();
  await expect(section.getByTestId("space-policy-bots")).not.toBeChecked();
  await expect(section.getByTestId("space-policy-bot-changes")).toBeChecked();
  await expect(section.getByTestId("space-policy-tools")).toBeChecked();
  await section.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "space-policy-owner");

  await section.getByTestId("space-policy-bots").click();
  await expect(section.getByTestId("space-policy-bots")).toBeChecked();
  await expect.poll(async () => (await policy("get")).membersCreateBots).toBe(true);
});
