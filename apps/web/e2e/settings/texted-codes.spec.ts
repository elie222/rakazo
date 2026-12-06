import type { Route } from "@playwright/test";
import { expect, test } from "@playwright/test";
import {
  captureScreenshot,
  completeOnboarding,
  openUserSettings,
  signup,
} from "../helpers/helpers";

// No relay runs in CI, so the status read answers as for a paired one that sent a code.
const status = {
  paired: true,
  enabled: true,
  connected: true,
  lastFillAt: new Date(Date.now() - 2 * 60_000).toISOString(),
  senders: [
    {
      id: "sender-1",
      sender: "EXAMPLEBANK",
      site: "example.test",
      createdAt: new Date(Date.now() - 60 * 60_000).toISOString(),
    },
  ],
};
const answer = (json: unknown) => (route: Route) => route.fulfill({ json: { json } });

test("shows a paired texted-code relay in the vault once the Labs feature is on", async ({
  page,
}, testInfo) => {
  await page.route("**/rpc/textedCodes/get", answer(status));
  await signup(page, `texted-codes-${Date.now()}@rakazo.test`, "password12", "Code Owner");
  await completeOnboarding(page);

  const labs = await openUserSettings(page, "labs");
  const lab = labs.getByRole("switch", { name: /Texted codes/ });
  await lab.click();
  await expect(lab).toBeChecked();

  const settings = await openUserSettings(page, "vault");
  const section = settings.getByTestId("texted-codes");
  await expect(section.getByTestId("texted-codes-state")).toHaveText("Connected");
  await expect(section.getByTestId("texted-codes-enabled")).toBeChecked();
  await expect(section.getByTestId("texted-codes-senders")).toContainText("EXAMPLEBANK");
  await captureScreenshot(page, testInfo, "vault-texted-codes");
});
