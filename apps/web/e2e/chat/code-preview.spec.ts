import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, signup } from "../helpers/helpers";

test("previews patch and shell attachments in chat", async ({ page }, testInfo) => {
  await signup(page, `code-preview-${Date.now()}@rakazo.test`, "password12", "Code Preview");
  await completeOnboarding(page);

  const files = [
    {
      name: "fix-greeting.patch",
      checkpoint: "patch-preview",
      text: `diff --git a/greeting.txt b/greeting.txt
--- a/greeting.txt
+++ b/greeting.txt
@@ -1,5 +1,5 @@
 Greetings
-Hello!
-Goodbye!
+Hello, team!
+See you soon!
 Thanks
 End
`,
      marker: "+Hello, team!",
    },
    {
      name: "deploy.sh",
      checkpoint: "shell-preview",
      text: `#!/usr/bin/env bash
# Print a message when the demo is ready.
status="ready"
if [ $status = "ready" ]; then
  echo "Demo is ready"
fi
`,
      marker: '"Demo is ready"',
    },
  ];

  await page.locator('input[type="file"]').setInputFiles(
    files.map(({ name, text }) => ({
      name,
      mimeType: "text/plain",
      buffer: Buffer.from(text),
    })),
  );
  const composer = page.getByRole("combobox", { name: /Message/ });
  await composer.fill("Here are the demo files");
  await composer.press("Enter");

  for (const { name, checkpoint, marker } of files) {
    await page.getByRole("button", { name: `Preview ${name}`, exact: true }).click();
    const dialog = page.getByRole("dialog", { name, exact: true });
    const preview = dialog.locator("pre[data-file-preview-body]");
    await expect(preview).toBeVisible();
    await expect(preview).toContainText(marker);
    await captureScreenshot(page, testInfo, checkpoint);
    await dialog.getByRole("button", { name: "Close preview" }).click();
    await expect(dialog).toBeHidden();
  }
});
