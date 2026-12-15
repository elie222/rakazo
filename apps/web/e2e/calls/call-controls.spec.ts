import type { Page, WebSocketRoute } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, rpc, signup } from "../helpers/helpers";
import { say, startCall } from "./call-audio";

test("an ongoing call stays in reach on a page outside the shell", async ({ page }, testInfo) => {
  const stamp = Date.now();
  await signup(page, `call-controls-${stamp}@rakazo.test`, "password12", "Call Controls");
  await completeOnboarding(page);
  await rpc(page, "voice/connect", { provider: "scripted", apiKey: "fake-call-voice-key" });
  await page.goto("/app");
  await page.waitForURL(/\/app\/[^/]+$/);
  // Until the voice status loads, the call button opens voice settings instead of calling.
  const callButton = page.getByTestId("call-button");
  await expect(callButton).toHaveAttribute("data-voice-ready", "");

  await callButton.click();
  const call = page.getByTestId("call-view");
  await expect(call).toBeVisible();

  await page.getByTestId("user-menu-trigger").click();
  await page.getByRole("button", { name: "Artifacts", exact: true }).click();
  await expect(page).toHaveURL(/\/app\/artifacts$/);
  await expect(page.getByRole("heading", { name: "Artifacts", exact: true })).toBeVisible();
  await expect(call).toBeVisible();
  await captureScreenshot(page, testInfo, "call-card-artifacts");

  await call.getByRole("button", { name: "Minimize call" }).click();
  const returnBar = page.getByTestId("call-return-bar");
  await expect(returnBar).toBeVisible();
  await expect(call).toBeHidden();
  await captureScreenshot(page, testInfo, "call-return-bar-artifacts");

  await returnBar.click();
  await expect(call).toBeVisible();
  await call.getByRole("button", { name: "Hang up" }).click();
  await expect(call).toBeHidden();
  await expect(returnBar).toBeHidden();
});

test("an active call keeps a chat read-aloud from starting", async ({ page }, testInfo) => {
  const stamp = Date.now();
  await signup(page, `read-aloud-call-${stamp}@rakazo.test`, "password12", "Read Aloud Call");
  await completeOnboarding(page);

  // A scripted reply gives the read-aloud control a message to act on.
  const composer = page.getByRole("combobox", { name: /Message/ });
  await composer.fill(`read-aloud-call-${stamp}`);
  await composer.press("Enter");
  const replyText = `i handled: read-aloud-call-${stamp}`;
  await expect(page.getByTestId("message-bot-bubble").filter({ hasText: replyText })).toBeVisible({
    timeout: 20_000,
  });

  await rpc(page, "voice/connect", { provider: "scripted", apiKey: "fake-call-voice-key" });
  await page.goto("/app");
  await page.waitForURL(/\/app\/[^/]+$/);
  const callButton = page.getByTestId("call-button");
  await expect(callButton).toHaveAttribute("data-voice-ready", "");
  // After the reload only the durable reply is on screen, so the locator is unambiguous.
  const message = page
    .locator("[data-message-id]")
    .filter({ has: page.getByTestId("message-bot-bubble").filter({ hasText: replyText }) })
    .last();
  const readAloud = page.getByRole("menuitem", { name: "Read aloud" });
  const openMessageMenu = async () => {
    await message.hover();
    await message.getByRole("button", { name: "More" }).click();
  };
  await openMessageMenu();
  await expect(readAloud).toBeEnabled();
  await page.keyboard.press("Escape");

  // The call owns the speaker: starting another read must stay unavailable for its length.
  await callButton.click();
  const call = page.getByTestId("call-view");
  await expect(call).toBeVisible();

  await call.getByRole("button", { name: "Minimize call" }).click();
  const returnBar = page.getByTestId("call-return-bar");
  await expect(returnBar).toBeVisible();
  await expect(call).toBeHidden();
  await openMessageMenu();
  await expect(readAloud).toBeDisabled();
  await captureScreenshot(page, testInfo, "read-aloud-paused-during-call");
  await page.keyboard.press("Escape");

  // Hanging up hands the speaker back to the chat.
  await returnBar.click();
  await expect(call).toBeVisible();
  await call.getByRole("button", { name: "Hang up" }).click();
  await expect(call).toBeHidden();
  await openMessageMenu();
  await expect(readAloud).toBeEnabled();
});

test("a refused live call falls back to a working voice transcript", async ({ page }, testInfo) => {
  await signup(page, `call-fallback-${Date.now()}@rakazo.test`, "password12", "Call Fallback");
  await completeOnboarding(page);
  await enableLiveVoice(page);
  await page.routeWebSocket("**/api/voice/live**", (socket) => {
    socket.send(JSON.stringify({ type: "closed", accessRefused: true, error: "Forbidden" }));
  });
  const call = await startCall(page);
  await expect(call.getByText(/turn-based audio/)).toBeVisible();
  await captureScreenshot(page, testInfo, "call-realtime-fallback");
  await call.getByRole("button", { name: "Transcript" }).click();
  await say(page, "remember that I like tea");
  await expect(call.getByText("remember that I like tea", { exact: true })).toBeVisible();
});

test("an interrupted live call explains why the call card closed", async ({ page }, testInfo) => {
  await signup(
    page,
    `call-interrupted-${Date.now()}@rakazo.test`,
    "password12",
    "Interrupted Call",
  );
  await completeOnboarding(page);
  await enableLiveVoice(page);
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () =>
      new AudioContext().createMediaStreamDestination().stream;
  });
  let live: WebSocketRoute | undefined;
  await page.routeWebSocket("**/api/voice/live**", (socket) => {
    live = socket;
    socket.send(JSON.stringify({ type: "ready", callId: "test", provider: "scripted" }));
  });
  const call = await startCall(page);
  live!.send(JSON.stringify({ type: "closed", error: "private details" }));
  await expect(call).toBeHidden();
  await expect(page.getByText(/live voice connection failed/i)).toBeVisible();
  await expect(page.getByText("private details")).toHaveCount(0);
  await captureScreenshot(page, testInfo, "live-call-interrupted");
});

async function enableLiveVoice(page: Page) {
  await page.route("**/rpc/voice/status**", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({ response, json: { ...body, json: { ...body.json, realtime: true } } });
  });
}
