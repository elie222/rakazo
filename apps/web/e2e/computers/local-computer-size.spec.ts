import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import {
  captureScreenshot,
  chooseOption,
  completeOnboarding,
  openUserSettings,
  signup,
} from "../helpers/helpers";

test("an account picks the memory for its local computer VMs", async ({ page }, testInfo) => {
  await signup(
    page,
    `local-computer-size-${randomUUID()}@rakazo.test`,
    "password12",
    "Local computers",
  );
  await completeOnboarding(page);
  let saved = { memoryGb: null as number | null, cpus: null as number | null };
  const options = {
    memoryGb: [2, 4, 6, 8],
    cpus: [1, 2, 4],
    defaults: { memoryGb: 2, cpus: 2 },
  };
  await page.route("**/rpc/cloudComputers/size/get", (route) =>
    route.fulfill({ json: { json: null } }),
  );
  await page.route(/\/rpc\/localComputers\/size\/get(\?|$)/, (route) =>
    route.fulfill({ json: { json: { saved, options } } }),
  );
  let sent: unknown = null;
  await page.route(/\/rpc\/localComputers\/size\/set(\?|$)/, async (route) => {
    const change = (route.request().postDataJSON() as { json: Partial<typeof saved> }).json;
    sent = change;
    saved = { ...saved, ...change };
    await route.fulfill({ json: { json: { ok: true } } });
  });
  const settings = await openUserSettings(page, "computer");
  const memory = settings.getByRole("combobox", { name: "Memory per computer" });
  await expect(memory).toHaveText("Default (2 GB)");
  await chooseOption(memory, "4 GB");
  await expect.poll(() => sent).toEqual({ memoryGb: 4 });
  await expect(memory).toHaveText("4 GB");
  await expect(settings.getByText("Applies on next start.")).toBeVisible();
  await captureScreenshot(page, testInfo, "local-computer-size");
});
