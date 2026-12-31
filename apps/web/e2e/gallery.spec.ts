import { expect, test } from "@playwright/test";
import { captureScreenshot } from "./helpers/helpers";

// Tall enough that each scenario's transcript fits without scrolling inside the chat pane.
test.use({ viewport: { width: 1280, height: 2200 } });

test("gallery keeps a paginated call closed and its follow-up visible", async ({
  page,
}, testInfo) => {
  await page.goto("/e2e/fixtures/gallery.html?scenario=calls&theme=light");
  const call = page.getByTestId("voice-chat-card").first();
  await expect(call.getByText("Deploy check", { exact: true })).toBeVisible();
  await expect(call.getByText("2:05", { exact: true })).toBeVisible();
  await expect(page.getByText("Here is the deployment checklist.", { exact: true })).toBeVisible();
  await expect(call.getByText("Here is the deployment checklist.")).toHaveCount(0);
  await captureScreenshot(page, testInfo, "paginated-call-marker");
});

test("a call transcript keeps each speaker's side when the app reads right to left", async ({
  page,
}) => {
  await page.goto("/e2e/fixtures/gallery.html?scenario=calls&theme=light");
  const call = page.getByTestId("voice-chat-card").last();
  await call.getByRole("button", { name: "Show transcript" }).click();
  await page.evaluate(() => {
    document.documentElement.dir = "rtl";
  });
  const textBox = (text: string) =>
    call.getByText(text, { exact: true }).evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const { left, right } = range.getBoundingClientRect();
      return { left, right };
    });
  const card = (await call.boundingBox())!;
  // The user's messages sit on the left here, the bot's on the right.
  const user = await textBox("Can we go over the offsite?");
  expect(user.left - card.x).toBeLessThan(30);
  const bot = await textBox("Sure. The Loft is booked for Tuesday.");
  expect(card.x + card.width - bot.right).toBeLessThan(30);
});

test("gallery shows a tool's question as plain text with its form", async ({ page }, testInfo) => {
  await page.goto("/e2e/fixtures/gallery.html?scenario=approvals&theme=light");
  const questions = page.getByTestId("tool-question-card");
  await expect(questions).toHaveCount(3);
  const [open, declined, permission] = await questions.all();
  await expect(open!.getByText("Run **send_email** to sam@example.test?")).toBeVisible();
  await expect(open!.getByRole("checkbox", { name: "Approve this call" })).toBeVisible();
  await expect(open!.getByRole("textbox", { name: "Reason" })).toBeVisible();
  await expect(open!.getByText("This call", { exact: true })).toBeVisible();
  await expect(open!.getByRole("button", { name: "Accept" })).toBeEnabled();
  await expect(open!.getByRole("button", { name: "Decline" })).toBeEnabled();
  await expect(declined!.getByText("Declined", { exact: true })).toBeVisible();
  await expect(permission!.getByText("Gmail · Approval required by Google")).toBeVisible();
  await expect(permission!.locator("strong")).toHaveText("2 external messages");
  await expect(permission!.getByRole("button", { name: "Always allow this tool" })).toBeEnabled();
  await expect(permission!.getByRole("button", { name: "Deny" })).toBeEnabled();
  await permission!.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "tool-question-card");
});

test("gallery renders a question's Markdown detail and keeps a draft as written", async ({
  page,
}, testInfo) => {
  await page.goto("/e2e/fixtures/gallery.html?scenario=questions&theme=light");
  const details = page.getByTestId("ask-detail");
  await expect(details).toHaveCount(2);
  // A draft the person is asked to read keeps every character.
  await expect(details.first()).toHaveText("Thanks Sam, Tuesday at 2 pm works for me.");
  await expect(details.first().locator("strong")).toHaveCount(0);
  await expect(details.last().locator("strong")).toHaveText([
    "Sender verified:",
    "Delete:",
    "Approve:",
  ]);
  await expect(details.last()).not.toContainText("**");
  await details.last().scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "question-markdown-detail");
  const card = page.getByTestId("question-card").filter({ hasText: "Acme Deals" });
  const choice = card.getByRole("button", { name: /Delete/ });
  await choice.click();
  await expect(choice).toHaveAttribute("aria-pressed", "true");
});

test("gallery shows routine changes as small rows", async ({ page }, testInfo) => {
  await page.goto("/e2e/fixtures/gallery.html?scenario=routines&theme=light");
  const rows = page.getByTestId("routine-event-row");
  await expect(rows).toHaveText([
    'Created routine "Morning stretch"',
    'Updated routine "Morning stretch"',
    'Updated routine "Morning stretch"',
    'Disabled routine "Morning stretch"',
    'Enabled routine "Morning stretch"',
    'Deleted routine "Morning stretch"',
  ]);
  await captureScreenshot(page, testInfo, "routine-change-rows");
});

test("gallery renders every chat scenario in both themes", async ({ page }, testInfo) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/e2e/fixtures/gallery.html?theme=light");
  const nav = page.getByRole("navigation");
  // The gallery draws after its translations load, and `all()` does not wait.
  await expect(nav).toBeVisible();
  const scenarios = await nav.locator("button:not([aria-pressed])").all();
  expect(scenarios.length).toBeGreaterThan(5);

  for (const scenario of scenarios) {
    const label = (await scenario.textContent())!;
    await scenario.click();
    await expect(scenario).toHaveAttribute("aria-current", "page");
    for (const theme of ["light", "dark"]) {
      const dark = nav.getByRole("button", { name: "Dark" });
      if ((await dark.getAttribute("aria-pressed")) !== String(theme === "dark"))
        await dark.click();
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await expect(page.getByTestId("gallery-frame")).not.toBeEmpty();
      if (label === "Rich content") {
        // Both load after mount and fall back quietly, so wait for the real content.
        await expect(page.locator("svg[class^='plot-']")).toBeVisible();
        await expect
          .poll(() =>
            page
              .locator('img[alt="whiteboard.svg"]')
              .evaluate((image: HTMLImageElement) => image.naturalWidth),
          )
          .toBeGreaterThan(0);
      }
      await captureScreenshot(
        page,
        testInfo,
        `gallery-${label.toLowerCase().replaceAll(" ", "-")}-${theme}`,
      );
    }
  }

  await nav.getByRole("button", { name: "Questions" }).click();
  await nav.getByRole("button", { name: "Phone width" }).click();
  const phone = page.frameLocator('iframe[title="Phone preview"]');
  await expect(phone.getByText("Which city should I use?")).toBeVisible();
  expect(
    await phone.locator("main").evaluate((element) => element.getBoundingClientRect().width),
  ).toBe(390);
  await captureScreenshot(page, testInfo, "gallery-questions-phone");
  expect(errors).toEqual([]);
});
