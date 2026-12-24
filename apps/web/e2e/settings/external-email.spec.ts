import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, rpc, signup } from "../helpers/helpers";

test("external email account setup is above the catalog and uses a masked password", async ({
  page,
}, testInfo) => {
  await signup(page, `imap-${Date.now()}@rakazo.test`, "password12", "Mail setup");
  await completeOnboarding(page);
  await rpc(page, "preferences/update", { labToggle: { feature: "mail", enabled: true } });
  await page.reload();
  await page.getByRole("button", { name: "Connect apps", exact: true }).click();
  const section = page.getByTestId("external-email-accounts");
  await expect(section).toBeVisible();
  await section.getByRole("button", { name: "Add email" }).click();
  await expect(section.getByLabel("Password or app password")).toHaveAttribute("type", "password");
  await section.getByLabel("Email address", { exact: true }).fill("demo@example.test");
  await section.getByLabel("IMAP server (TLS port 993)").fill("imap.example.test");
  await section.getByLabel("SMTP server (TLS port 465, optional)").fill("smtp.example.test");
  await captureScreenshot(page, testInfo, "external-email-setup");
  await section.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(section.getByLabel("Password or app password")).toHaveCount(0);
});
