import { expect, test } from "@playwright/test";
import { captureScreenshot } from "../helpers/helpers";

test("directs mixed Arabic-English text by its majority script", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1080, height: 1020 });
  await page.goto("/e2e/fixtures/mixed-arabic.html");

  const card = page.getByTestId("question-card");
  await expect(card.getByText("أعمل إيه بخصوص صفحة رواق؟", { exact: true })).toBeVisible();
  const detail = card.getByTestId("ask-detail");
  await expect(detail).toHaveText("OTG لينك الليكدإن اللي بعته باسم مش RiwaQ والفورم طالب تحديداً");
  await expect(detail).toHaveAttribute("dir", "rtl");

  const arabicLabel = "OTG صفحة رواق - سيبه وجرّب من غير IG/X";
  const arabicChoice = card.getByRole("button", { name: arabicLabel, exact: true });
  const englishChoice = card.getByRole("button", { name: "Send it", exact: true });
  await expect(arabicChoice).toBeEnabled();
  await expect(englishChoice).toBeEnabled();
  await expect(arabicChoice.getByText(arabicLabel, { exact: true })).toHaveAttribute("dir", "rtl");
  await expect(englishChoice.getByText("Send it", { exact: true })).toHaveAttribute("dir", "auto");

  await card.scrollIntoViewIfNeeded();
  await expect(card).toBeInViewport({ ratio: 1 });
  await captureScreenshot(page, testInfo, "ask-card-mixed-arabic");

  const bubble = page.getByTestId("message-bot-bubble").filter({ hasText: "worldranklist:" });
  const arabicParagraph = bubble.locator("p").filter({ hasText: /^worldranklist:/ });
  await expect(arabicParagraph).toHaveAttribute("dir", "rtl");
  await expect(bubble.getByText("Here are the options.", { exact: true })).toBeVisible();
  await expect(
    bubble.getByRole("listitem").filter({ hasText: "Check the LinkedIn page." }),
  ).toBeVisible();
  await expect(bubble.getByRole("listitem").filter({ hasText: /^OTG صفحة رواق/ })).toHaveAttribute(
    "dir",
    "rtl",
  );
  await bubble.scrollIntoViewIfNeeded();
  await expect(bubble).toBeInViewport({ ratio: 1 });
  await captureScreenshot(page, testInfo, "markdown-mixed-arabic");
});
