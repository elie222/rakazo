import { expect, test } from "@playwright/test";
import { completeOnboarding, openEmailSignIn, signup } from "../helpers/helpers";

test("signing in again to the account in use with an emailed code returns to the app", async ({
  page,
}) => {
  const email = `same-account-${Date.now()}@rakazo.test`;
  await signup(page, email, "password12", "Same Account QA");
  await completeOnboarding(page);
  await page.getByRole("button", { name: /^Account menu for/ }).click();
  await page.getByTestId("account-menu-header").click();
  await page.getByRole("button", { name: "Add another account" }).click();
  await expect(page).toHaveURL(/\/sign-in/);
  await openEmailSignIn(page);
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  const sentCode = async () => {
    const response = await page.request.get(`${process.env.API_URL}/__e2e/emails`);
    const sent = (await response.json()) as { to: string; text: string }[];
    return sent
      .filter(({ to }) => to === email)
      .flatMap(({ text }) => text.match(/^\d{6}$/m) ?? [])[0];
  };
  await expect.poll(sentCode).toBeTruthy();
  const code = await sentCode();
  await page.getByRole("textbox").first().pressSequentially(code!);
  await expect(page).toHaveURL(/\/app/);
});
