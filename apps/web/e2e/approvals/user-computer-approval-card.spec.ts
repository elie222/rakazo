import { expect, test } from "@playwright/test";
import type { ThreadSnapshot } from "@rakazo/contracts";
import { captureScreenshot, completeOnboarding, signup } from "../helpers/helpers";

test("asks before running a command on the user's computer", async ({ page }, testInfo) => {
  const stamp = Date.now();
  await signup(page, `user-computer-${stamp}@rakazo.test`, "password12", "User Computer");
  await completeOnboarding(page);

  const composer = page.getByPlaceholder(/Message/);
  await composer.fill("run hostname on my computer");
  await page.keyboard.press("Enter");

  const transcript = page.getByTestId("transcript");
  await expect(transcript.getByText("Run on your computer?", { exact: true })).toBeVisible({
    timeout: 60_000,
  });
  const allow = page.getByRole("button", { name: "Allow in this space", exact: true });
  await expect(allow).toBeVisible();
  await expect(page.getByRole("button", { name: "Deny", exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "user-computer-approval-card");

  await allow.click();
  await expect(transcript.getByText("Allowed in this space", { exact: true })).toBeVisible();

  // The emulated desktop (see UserDeviceEmulator) records what it ran; tool output is not
  // shown in the transcript, so check that the approved command reached it.
  const api = process.env.API_URL ?? "http://127.0.0.1:3110";
  await expect
    .poll(async () => {
      const response = await page.request.get(`${api}/__e2e/user-device-requests`);
      const requests = (await response.json()) as Array<{
        request: { method: string; command?: { argv: string[] } };
      }>;
      return requests.some(
        ({ request }) =>
          request.method === "execute" && request.command?.argv.at(-1) === "hostname",
      );
    })
    .toBe(true);
});

test("shows the device and exact command for a one-time desktop approval", async ({
  page,
}, testInfo) => {
  await signup(page, `desktop-once-${Date.now()}@rakazo.test`, "password12", "Desktop Approval");
  await completeOnboarding(page);
  const transcript = page.getByTestId("transcript");
  await page.getByPlaceholder(/Message/).fill("run hostname on my computer");
  await page.keyboard.press("Enter");
  await expect(
    transcript.getByRole("button", { name: "Allow in this space", exact: true }),
  ).toBeVisible({
    timeout: 60_000,
  });

  // Show the paired device's card in the pending chat. Its display-only IDs cannot answer the stored approval.
  await page.route("**/rpc/threads/get", async (route) => {
    const response = await route.fetch();
    const body: { json: ThreadSnapshot } = await response.json();
    for (const message of body.json.messages) {
      const ask = message.blocks.find(
        (entry) => entry.kind === "ask" && entry.text === "Run on your computer?",
      );
      if (ask?.kind !== "ask") continue;
      message.id = "display-approval-message";
      ask.approvalEffectId = "display-effect";
      ask.detail = 'Computer "Studio Mac"\nDirectory "~"\nCommand "hostname"';
      ask.actions = [
        { id: "allow", label: "Allow once" },
        { id: "deny", label: "Deny" },
      ];
    }
    await route.fulfill({ response, json: body });
  });
  await page.reload();
  await expect(transcript.getByTestId("ask-detail")).toHaveText(
    'Computer "Studio Mac"\nDirectory "~"\nCommand "hostname"',
  );
  await expect(transcript.getByRole("button", { name: "Allow once", exact: true })).toBeVisible();
  await expect(transcript.getByRole("button", { name: "Deny", exact: true })).toBeVisible();
  await expect(
    transcript.getByRole("button", { name: /always allow|allow in this space/i }),
  ).toHaveCount(0);
  await captureScreenshot(page, testInfo, "paired-desktop-shell-approval");
});
