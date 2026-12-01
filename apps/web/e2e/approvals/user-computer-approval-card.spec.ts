import { expect, test } from "@playwright/test";
import type { ThreadSnapshot } from "@rakazo/contracts";
import {
  buildApprovalAskBlock,
  desktopApprovalComputer,
  desktopWriteApprovalDetail,
} from "../../../../packages/adapters/src/approvals/approval-ask";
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

  // The emulator supplies a pending chat. The display fixture uses the production card builder
  // and synthetic message/effect IDs, so its buttons cannot answer the stored legacy approval.
  const device = {
    deviceId: "display-device",
    name: "Studio Mac",
    platform: "darwin",
    connected: true,
    bound: true,
  };
  const args = { computerId: device.deviceId, command: "hostname" };
  const computer = desktopApprovalComputer([device], device.deviceId, []);
  const block = buildApprovalAskBlock("display-effect", "user_computer_shell", args, [], {
    onceOnly: true,
    desktopWriteDetail: desktopWriteApprovalDetail(args, [], computer),
  });
  await page.route("**/rpc/threads/get", async (route) => {
    const response = await route.fetch();
    const body: { json: ThreadSnapshot } = await response.json();
    const card = body.json.messages.find((message) =>
      message.blocks.some(
        (entry) => entry.kind === "ask" && entry.text === "Run on your computer?",
      ),
    );
    if (card) {
      card.id = "display-approval-message";
      card.blocks = [block];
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
