import { expect, test } from "@playwright/test";
import { AI_DISCLOSURE_VERSION, AI_PRIVACY_URL } from "@rakazo/contracts";
import {
  captureScreenshot,
  chooseOption,
  completeOnboarding,
  openUserSettings,
  rpc,
  signup,
} from "../helpers/helpers";

test("Voice offers subscription sign-in and reveals the API-key field on request", async ({
  page,
}, testInfo) => {
  await signup(page, `voice-sign-in-${Date.now()}@rakazo.test`, "password12", "Voice Preview");
  await completeOnboarding(page);
  await openUserSettings(page, "voice");
  const voice = page.getByTestId("voice-settings");
  await chooseOption(voice.getByRole("combobox", { name: "Provider" }), "xAI");
  await expect(voice.getByRole("button", { name: /^Sign in with / })).toBeVisible();
  const key = voice.getByLabel("API key", { exact: true });
  const revealKey = voice.getByRole("button", { name: "Or paste an API key" });
  await expect(revealKey).toBeVisible();
  await expect(key).toHaveCount(0);
  await captureScreenshot(page, testInfo, "voice-subscription-sign-in");
  await revealKey.click();
  await expect(key).toBeFocused();
});

test("a self-hosted voice connection offers a separate transcription server", async ({
  page,
}, testInfo) => {
  // The screenshot never submits the form or contacts a speech server.
  const stamp = Date.now();
  await signup(page, `voice-stt-${stamp}@rakazo.test`, "password12", "Voice Transcription Preview");
  await completeOnboarding(page);
  await openUserSettings(page, "voice");
  const voice = page.getByTestId("voice-settings");
  await chooseOption(voice.getByRole("combobox", { name: "Provider" }), "Self-hosted");
  await voice.getByLabel("Server URL", { exact: true }).fill("http://127.0.0.1:8880/v1");
  await expect(voice.getByLabel("Transcription API key")).toHaveCount(0);
  await voice.getByLabel("Transcription server URL").fill("http://127.0.0.1:8881/v1");
  await expect(voice.getByLabel("Transcription API key")).toBeVisible();
  const vocabulary = voice.getByLabel("Transcription vocabulary", { exact: true });
  await expect(vocabulary).toBeVisible();
  await vocabulary.fill("Acme, Xyla");
  await voice.getByLabel("Transcription API key").scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "voice-self-hosted-transcription-server");
});

test("changing the OpenAI call model keeps the selected voice", async ({ page }, testInfo) => {
  await signup(page, `call-model-${Date.now()}@rakazo.test`, "password12", "Voice Preview");
  await completeOnboarding(page);
  // Use the real catalog, with a saved connection fixture so no key or provider call is needed.
  const credential = {
    id: "voice-preview",
    provider: "openai",
    isDefault: true,
    hasKey: true,
    voiceId: "marin",
    speechModel: "",
    transcribe: true,
  };
  await page.route("**/rpc/voice/credentials", (route) =>
    route.fulfill({ json: { json: [credential] } }),
  );
  await page.route("**/rpc/voice/status", (route) =>
    route.fulfill({ json: { json: { ready: true, provider: "openai" } } }),
  );
  await page.route("**/rpc/voice/voices", (route) =>
    route.fulfill({ json: { json: [{ id: "marin", label: "Marin" }] } }),
  );
  await page.route("**/rpc/voice/setSpeechModel", (route) =>
    route.fulfill({
      json: { json: { ...credential, callModel: route.request().postDataJSON().json.callModel } },
    }),
  );
  await openUserSettings(page, "voice");
  const voice = page.getByTestId("voice-settings");
  const model = voice.getByRole("combobox", { name: "Call model" });
  await expect(model).toContainText("GPT-Realtime 2.1");
  await chooseOption(model, "GPT-Live 1.1");
  await expect(model).toContainText("GPT-Live 1.1");
  await expect(voice.getByText("Marin", { exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "voice-call-model");
});

test("automatic call language is opt-in and persists on this device", async ({
  page,
}, testInfo) => {
  await signup(page, `voice-language-${Date.now()}@rakazo.test`, "password12", "Voice Preview");
  await completeOnboarding(page);
  await openUserSettings(page, "voice");
  const setting = page.getByRole("switch", { name: "Detect call language automatically" });
  await expect(setting).not.toBeChecked();
  await setting.click();
  await expect(setting).toBeChecked();
  await setting.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "voice-automatic-language");
  await page.reload();
  await expect(setting).toBeChecked();
});

test("read-aloud asks before sharing voice data and cancel sends no speech", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  await signup(
    page,
    `voice-consent-${stamp}@rakazo.test`,
    "password12",
    "Voice Disclosure Preview",
  );
  await completeOnboarding(page);
  const composer = page.getByRole("combobox", { name: /Message/ });
  await composer.fill(`voice-consent-${stamp}`);
  await composer.press("Enter");
  const reply = page
    .getByTestId("message-bot-bubble")
    .filter({ hasText: `i handled: voice-consent-${stamp}` });
  await expect(reply).toBeVisible({ timeout: 20_000 });
  await rpc(page, "voice/connect", { provider: "scripted", apiKey: "fake-voice-key" });
  await page.goto("/app");
  await page.waitForURL(/\/app\/[^/]+$/);
  await expect(page.getByTestId("call-button")).toHaveAttribute("data-voice-ready", "");
  const recipient = {
    key: "voice-fixture",
    name: "Example speech server",
    detail: "https://speech.example.test",
    use: "voice",
    allowed: false,
  };
  await page.route("**/rpc/aiConsent/status", (route) =>
    route.fulfill({
      json: {
        json: { scope: "account-space", version: AI_DISCLOSURE_VERSION, recipients: [recipient] },
      },
    }),
  );
  let speechRequests = 0;
  let grants = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/voice/speak") speechRequests += 1;
    if (new URL(request.url()).pathname === "/rpc/aiConsent/allow") grants += 1;
  });
  const message = page.locator("[data-message-id]").filter({ has: reply }).last();
  const readAloud = page.getByRole("menuitem", { name: "Read aloud" });
  await message.hover();
  await message.getByRole("button", { name: "More" }).click();
  await expect(readAloud).toBeEnabled();
  await readAloud.click();
  const disclosure = page.getByRole("alertdialog");
  await expect(
    disclosure.getByRole("heading", { name: "Share voice data with Example speech server?" }),
  ).toBeVisible();
  await expect(disclosure.getByRole("link", { name: "Privacy policy" })).toHaveAttribute(
    "href",
    AI_PRIVACY_URL,
  );
  expect(speechRequests).toBe(0);
  expect(grants).toBe(0);
  await captureScreenshot(page, testInfo, "voice-data-sharing-disclosure");
  await disclosure.getByRole("button", { name: "Cancel" }).click();
  await expect(disclosure).toBeHidden();
  await message.hover();
  await message.getByRole("button", { name: "More" }).click();
  await expect(readAloud).toBeEnabled();
  expect(speechRequests).toBe(0);
  expect(grants).toBe(0);
});
