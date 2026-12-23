import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, signup } from "../helpers/helpers";

test("agent-attached files appear as cards with previews and downloads", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  await signup(page, `artifact-card-${stamp}@rakazo.test`, "password12", "Artifact Card");
  await completeOnboarding(page);

  const composer = page.getByPlaceholder(/Message/);
  await composer.fill("write path notes/result.txt and attach it to the thread says Result notes");
  await page.keyboard.press("Enter");

  // Text files open in the viewer instead of downloading.
  const fileCard = page.getByRole("button", { name: "Preview result.txt" });
  await expect(fileCard).toBeVisible({ timeout: 30_000 });
  await captureScreenshot(page, testInfo, "current-file-card");
  await fileCard.click();

  const textDialog = page.getByRole("dialog", { name: "result.txt" });
  await expect(textDialog.getByText("Result notes")).toBeVisible();
  await captureScreenshot(page, testInfo, "text-preview-open");
  const downloadPromise = page.waitForEvent("download");
  await textDialog.getByRole("button", { name: "Download result.txt" }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe("result.txt");
  await page.keyboard.press("Escape");
  await expect(textDialog).toHaveCount(0);

  await expect(page.getByTestId("composer-bar")).toBeVisible({ timeout: 30_000 });
  await composer.fill(
    "write path notes/preview.md and attach it to the thread says # Project preview",
  );
  await page.keyboard.press("Enter");

  const previewButton = page.getByRole("button", { name: "Preview preview.md" });
  await expect(previewButton).toBeVisible({ timeout: 30_000 });
  await captureScreenshot(page, testInfo, "markdown-file-card");
  let releasePreview = () => {};
  const previewReady = new Promise<void>((resolve) => {
    releasePreview = resolve;
  });
  await page.route("**/api/artifacts/*", async (route) => {
    await previewReady;
    await route.continue();
  });
  await previewButton.click();

  const dialog = page.getByRole("dialog", { name: "preview.md" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("status", { name: "Loading preview…" })).toBeVisible();
  await expect(dialog).not.toContainText("Loading preview…");
  await captureScreenshot(page, testInfo, "markdown-preview-loading-spinner");
  releasePreview();
  await expect(dialog.getByRole("heading", { name: "Project preview" })).toBeVisible();
  const closeButton = dialog.getByRole("button", { name: "Close preview" });
  const downloadButton = dialog.getByRole("button", { name: "Download preview.md" });
  const copyButton = dialog.getByRole("button", { name: "Copy preview.md" });
  await expect(closeButton).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(copyButton).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(closeButton).toBeFocused();
  await captureScreenshot(page, testInfo, "markdown-preview-open");

  const markdownDownloadPromise = page.waitForEvent("download");
  await downloadButton.click();
  const markdownDownload = await markdownDownloadPromise;
  expect(markdownDownload.suggestedFilename()).toBe("preview.md");

  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(previewButton).toBeFocused();

  await expect(page.getByTestId("composer-bar")).toBeVisible({ timeout: 30_000 });
  await composer.fill(
    "write path notes/page.html and attach it to the thread says <h1>Rendered page</h1><p id=ran></p><script>document.getElementById('ran').textContent = 'script ran'</script>",
  );
  await page.keyboard.press("Enter");

  const htmlPreviewButton = page.getByRole("button", { name: "Preview page.html" });
  await expect(htmlPreviewButton).toBeVisible({ timeout: 30_000 });
  await htmlPreviewButton.click();

  const htmlDialog = page.getByRole("dialog", { name: "page.html" });
  await expect(htmlDialog).toBeVisible();
  // The viewer loads the network shell, which renders the document in a nested sandboxed frame.
  const shell = htmlDialog.locator('iframe[title="page.html"]');
  await expect(shell).toHaveAttribute("src", "/html-viewer.html");
  const preview = shell.contentFrame().locator("iframe#preview").contentFrame();
  await expect(preview.getByRole("heading", { name: "Rendered page" })).toBeVisible();
  await expect(preview.getByText("script ran")).toBeVisible();
  // The preview's opaque origin keeps it away from the app's storage and DOM.
  expect(await preview.locator("body").evaluate(() => window.origin)).toBe("null");
  await captureScreenshot(page, testInfo, "html-preview-open");

  // Maximizing only resizes the dialog: what the reader did on the page stays.
  await preview.locator("#ran").evaluate((node) => (node.textContent = "changed by the reader"));
  const compact = (await htmlDialog.boundingBox())!;
  const viewport = page.viewportSize()!;
  expect(compact.width).toBeLessThan(viewport.width - 200);
  await htmlDialog.getByRole("button", { name: "Maximize" }).click();
  await expect.poll(async () => (await htmlDialog.boundingBox())!.width).toBe(viewport.width - 32);
  await expect(preview.getByText("changed by the reader")).toBeVisible();
  await captureScreenshot(page, testInfo, "html-preview-maximized");
  await htmlDialog.getByRole("button", { name: "Restore" }).click();
  await expect.poll(async () => (await htmlDialog.boundingBox())!.width).toBe(compact.width);
  await expect(preview.getByText("changed by the reader")).toBeVisible();
});

test("audio attachments can retry a failed preview without leaving the card", async ({
  page,
}, testInfo) => {
  await signup(page, `audio-retry-${Date.now()}@rakazo.test`, "password12", "Audio Retry");
  await completeOnboarding(page);

  // A short silent PCM WAV exercises native controls without an external audio service.
  const wav = Buffer.alloc(44 + 1600);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(1600, 40);
  await page.locator('input[type="file"]').setInputFiles({
    name: "clip.wav",
    mimeType: "audio/wav",
    buffer: wav,
  });
  const composer = page.getByRole("combobox", { name: /Message/ });
  await composer.fill("Here is the audio clip");
  await composer.press("Enter");
  const play = page.getByRole("button", { name: "Play clip.wav", exact: true });
  await expect(play).toBeVisible({ timeout: 30_000 });
  await page.route("**/api/artifacts/*", (route) => route.abort("failed"));
  await play.click();
  await expect(page.getByRole("alert")).toContainText("Could not load this file.");
  await expect(play).toBeEnabled();
  await expect(page.getByRole("button", { name: "Download clip.wav", exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "audio-preview-failure-retry");
  await page.unroute("**/api/artifacts/*");
  await play.click();
  const audio = page.locator('audio[aria-label="clip.wav"]');
  await expect(audio).toBeVisible();
  await expect(audio).toHaveAttribute("controls", "");
  await expect(play).toHaveCount(0);
  await expect(page.getByText("Could not load this file.", { exact: true })).toHaveCount(0);
  await captureScreenshot(page, testInfo, "audio-preview-recovered");
});

test("MP4 attachments play inside the transcript", async ({ page }, testInfo) => {
  await signup(page, `inline-video-${Date.now()}@rakazo.test`, "password12", "Inline Video");
  await completeOnboarding(page);
  const name = "demo.mp4";
  await page.locator('input[type="file"]').setInputFiles({
    name,
    mimeType: "video/mp4",
    buffer: readFileSync(new URL("../fixtures/inline-video.mp4", import.meta.url)),
  });
  const composer = page.getByRole("combobox", { name: /Message/ });
  await composer.fill("Here is the video");

  const transcript = page.getByTestId("transcript");
  let artifactReads = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.startsWith("/api/artifacts/")) artifactReads++;
  });
  await composer.press("Enter");

  const video = transcript.locator(`video[aria-label="${name}"]`);
  await expect(video).toBeVisible();
  await expect
    .poll(() => video.evaluate((element: HTMLVideoElement) => element.readyState))
    .toBeGreaterThanOrEqual(2);
  expect(await video.evaluate((element: HTMLVideoElement) => element.paused)).toBe(true);
  await captureScreenshot(page, testInfo, "inline-video-thumbnail");

  await transcript.getByRole("button", { name: `Play ${name}` }).click();
  await expect(video).toHaveAttribute("controls", "");
  await expect
    .poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime))
    .toBeGreaterThan(0);
  await expect(page.getByRole("dialog", { name })).toHaveCount(0);
  await captureScreenshot(page, testInfo, "inline-video-player");
  const downloadPromise = page.waitForEvent("download");
  await transcript.getByRole("button", { name: `Download ${name}` }).click();
  expect((await downloadPromise).suggestedFilename()).toBe(name);
  expect(artifactReads).toBe(1);
});
