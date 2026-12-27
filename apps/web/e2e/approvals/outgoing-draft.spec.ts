import { expect, test } from "@playwright/test";
import { captureScreenshot } from "../helpers/helpers";

test("an outgoing email can be reviewed and edited before sending", async ({ page }, testInfo) => {
  await page.goto("/e2e/fixtures/gallery.html?embed&scenario=approvals&theme=dark");
  const draft = page.getByTestId("outgoing-draft-card");
  await expect(draft.getByRole("textbox", { name: "To" })).toHaveValue("sam@example.test");
  await expect(draft.getByRole("textbox", { name: "Cc" })).toHaveValue("alex@example.test");
  await expect(draft.getByRole("textbox", { name: "Subject" })).toHaveValue("Friday handoff");
  await expect(draft.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
  await draft.scrollIntoViewIfNeeded();
  const screenshot = testInfo.outputPath("outgoing-email-draft.png");
  await draft.screenshot({ path: screenshot, animations: "disabled", caret: "hide" });
  await testInfo.attach("outgoing-email-draft", { contentType: "image/png", path: screenshot });

  await draft.getByRole("textbox", { name: "To" }).fill("invalid");
  await expect(draft.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
  await draft.getByRole("textbox", { name: "To" }).fill("taylor@example.test");
  await draft.getByRole("textbox", { name: "Subject" }).fill("");
  await draft.getByRole("textbox", { name: "Message" }).fill("");
  await expect(draft.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
  await draft.getByRole("textbox", { name: "Message" }).fill("Could you review this on Thursday?");
  await expect(draft.getByRole("textbox", { name: "To" })).toHaveValue("taylor@example.test");
  await expect(draft.getByRole("textbox", { name: "Message" })).toHaveValue(
    "Could you review this on Thursday?",
  );
  await expect(draft.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
});

test("a public reply can be edited and posted without a recipient", async ({ page }, testInfo) => {
  await page.goto("/e2e/fixtures/gallery.html?embed&scenario=post-draft&theme=light");
  const draft = page.getByTestId("outgoing-draft-card");
  await expect(draft).toContainText("X reply");
  await expect(draft.getByRole("link", { name: "View post" })).toHaveAttribute(
    "href",
    "https://x.com/i/web/status/1900000000000000000",
  );
  await expect(draft.getByRole("textbox", { name: "To" })).toHaveCount(0);
  await expect(draft.getByRole("button", { name: "Post", exact: true })).toBeEnabled();
  await draft.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "outgoing-post-draft");

  await draft.getByRole("textbox", { name: "Message" }).fill(" ");
  await expect(draft.getByRole("button", { name: "Post", exact: true })).toBeDisabled();
});

test("a batched app action approval shows its details and controls", async ({ page }, testInfo) => {
  await page.goto("/e2e/fixtures/gallery.html?embed&scenario=batched-app-action&theme=light");
  const detail = page.getByTestId("ask-detail");
  const card = detail.locator("..");

  await expect(detail).toBeVisible();
  await expect(card.getByRole("button", { name: "Allow once", exact: true })).toBeVisible();
  await card.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "01-batched-app-action-approval-card");
});
