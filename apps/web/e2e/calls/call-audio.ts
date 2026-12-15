import type { Page } from "@playwright/test";
import { expect } from "@playwright/test";
import { rpc } from "../helpers/helpers";

/** Connects the scripted voice and calls the bot, with the caller's words and playback in the test's hands. */
export async function startCall(page: Page) {
  await rpc(page, "voice/connect", { provider: "scripted", apiKey: "fake-call-voice-key" });
  await page.addInitScript(() => {
    // There is no microphone here: the caller's words go straight to the browser recognizer.
    let current: { onresult: ((event: unknown) => void) | null } | null = null;
    class Recognition {
      continuous = false;
      interimResults = false;
      lang = "";
      onresult: ((event: unknown) => void) | null = null;
      onerror = null;
      onend = null;
      start() {
        current = this;
      }
      stop() {
        if (current === this) current = null;
      }
      abort() {
        this.stop();
      }
    }
    // Each clip plays until the test ends it, so the caption being read stays on the card. The
    // scripted clip is not real audio, so its decode error must not end it early.
    const clips: HTMLMediaElement[] = [];
    HTMLMediaElement.prototype.play = function () {
      this.onerror = null;
      clips.push(this);
      return new Promise<void>(() => undefined);
    };
    Object.assign(window, {
      SpeechRecognition: Recognition,
      say: (transcript: string) => {
        if (!current) throw new Error("No recognizer is listening");
        current.onresult?.({ resultIndex: 0, results: [[{ transcript }]] });
      },
      finishClip: () => clips.at(-1)?.dispatchEvent(new Event("ended")),
    });
  });
  const voiceStatus = page.waitForResponse((response) => response.url().includes("/voice/status"));
  await page.reload();
  await voiceStatus;
  // Until voice is ready, the button opens settings instead.
  const callButton = page.getByTestId("call-button");
  await expect(callButton).toHaveAttribute("data-voice-ready", "");
  await callButton.click();
  const call = page.getByTestId("call-view");
  await expect(call.getByText("Listening", { exact: true })).toBeVisible();
  return call;
}

export async function say(page: Page, transcript: string) {
  await page.evaluate(
    (text) => (window as unknown as { say(text: string): void }).say(text),
    transcript,
  );
}
