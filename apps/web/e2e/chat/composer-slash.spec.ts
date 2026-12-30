import { expect, test } from "@playwright/test";
import {
  activeBotId,
  captureScreenshot,
  completeOnboarding,
  rpc,
  signup,
} from "../helpers/helpers";

test("Enter picks the highlighted slash skill instead of sending", async ({ page }, testInfo) => {
  await signup(page, `slash-enter-${Date.now()}@rakazo.test`, "password12", "Slash Owner");
  await completeOnboarding(page);
  const descriptionPrefix = `Review 👍🏽 ${"i".repeat(60)}`;
  await rpc(page, "agentSkills/create", {
    content: [
      "---",
      "name: weekly-review",
      `description: ${descriptionPrefix}👍🏽more`,
      "---",
      "",
      "List what shipped, what slipped, and what is blocked.",
    ].join("\n"),
  });
  await page.reload();
  const composer = page.getByRole("combobox", { name: /^Message/ });
  await composer.fill("/week");
  const skill = page
    .getByTestId("slash-picker")
    .getByRole("option", { name: "Skill weekly-review", exact: true });
  await expect(skill).toHaveAttribute("aria-selected", "true");
  await expect(skill.getByText(`${descriptionPrefix}…`, { exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "composer-slash-highlight");
  await composer.press("Enter");
  await expect(page.getByRole("button", { name: "Remove skill weekly-review" })).toBeVisible();
  await expect(composer).toHaveValue("");
  await expect(page.getByText("/week", { exact: true })).toHaveCount(0);
});

test("a slash skill picked mid-message keeps the words around it", async ({ page }, testInfo) => {
  await signup(page, `slash-inline-${Date.now()}@rakazo.test`, "password12", "Slash Owner");
  await completeOnboarding(page);
  await rpc(page, "agentSkills/create", {
    content: [
      "---",
      "name: weekly-review",
      "description: Summarize the week's progress and blockers.",
      "---",
      "",
      "List what shipped, what slipped, and what is blocked.",
    ].join("\n"),
  });
  await page.reload();
  const composer = page.getByRole("combobox", { name: /^Message/ });
  await composer.fill("please run /week");
  await expect(
    page
      .getByTestId("slash-picker")
      .getByRole("option", { name: "Skill weekly-review", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  await composer.press("Enter");
  await expect(composer).toHaveValue("please run ");
  await expect(page.getByRole("button", { name: "Remove skill weekly-review" })).toBeVisible();
  await captureScreenshot(page, testInfo, "composer-slash-inline");
});

test("every slash pick adds another skill to the message", async ({ page }, testInfo) => {
  await signup(page, `slash-several-${Date.now()}@rakazo.test`, "password12", "Slash Owner");
  await completeOnboarding(page);
  for (const name of ["weekly-review", "release-notes"]) {
    await rpc(page, "agentSkills/create", {
      content: [
        "---",
        `name: ${name}`,
        `description: Steps for ${name}.`,
        "---",
        "",
        "Steps.",
      ].join("\n"),
    });
  }
  await page.reload();
  const composer = page.getByRole("combobox", { name: /^Message/ });
  const option = (name: string) =>
    page.getByTestId("slash-picker").getByRole("option", { name: `Skill ${name}`, exact: true });
  await composer.fill("/week");
  await expect(option("weekly-review")).toHaveAttribute("aria-selected", "true");
  await composer.press("Enter");
  await composer.fill("draft /rel");
  await expect(option("release-notes")).toHaveAttribute("aria-selected", "true");
  await composer.press("Enter");
  await expect(composer).toHaveValue("draft ");
  await expect(page.getByRole("button", { name: "Remove skill weekly-review" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Remove skill release-notes" })).toBeVisible();
  await captureScreenshot(page, testInfo, "composer-slash-several");
});

test("diagnose opens a copyable report without sharing chat text", async ({
  page,
  context,
}, testInfo) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await signup(page, `diagnose-${Date.now()}@rakazo.test`, "password12", "Demo");
  await completeOnboarding(page);
  const composer = page.getByRole("combobox", { name: /^Message/ });
  await expect(composer).toBeVisible();
  const text = "Private sample for the diagnostics test";
  await rpc(page, "threads/send", { botId: activeBotId(page), text });
  await composer.fill("/diagnose");
  await page.getByRole("option", { name: "Diagnose reply" }).click();
  const dialog = page.getByRole("dialog", { name: "Reply diagnostics" });
  const copy = dialog.getByRole("button", { name: "Copy report" });
  await expect(copy).toBeVisible();
  await captureScreenshot(page, testInfo, "reply-diagnostics");
  await page.setViewportSize({ width: 720, height: 240 });
  await expect(dialog).toBeInViewport({ ratio: 0.99 });
  await copy.scrollIntoViewIfNeeded();
  await expect(copy).toBeInViewport({ ratio: 0.99 });
  await copy.click();
  await expect(dialog.getByRole("button", { name: "Copied" })).toBeVisible();
  const report = await page.evaluate(() => navigator.clipboard.readText());
  expect(report).toContain("Attempts:");
  expect(report).not.toContain(text);
  await page.keyboard.press("Escape");
  await expect(composer).toHaveValue("");
});
