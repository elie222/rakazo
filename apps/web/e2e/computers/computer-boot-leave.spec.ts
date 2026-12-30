import type { Page, Route } from "@playwright/test";
import { expect, test } from "@playwright/test";
import {
  activeBotId,
  captureScreenshot,
  completeOnboarding,
  createNamedBot,
  openBotPanel,
  rpc,
  signup,
} from "../helpers/helpers";

const screenUrl = "https://screen.example/vnc.html";

async function routeScreen(page: Page) {
  await page.route("https://screen.example/**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<!doctype html><title>Test desktop</title><p>Desktop connected</p>",
    }),
  );
  await page.route("**/rpc/computer/screenUrl", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ json: { url: screenUrl } }),
    }),
  );
}

test("an unreadable backup offers a permission check instead of cleanup", async ({
  page,
}, testInfo) => {
  await signup(page, `backup-read-${Date.now()}@rakazo.test`, "password12", "Backup Read");
  await completeOnboarding(page);
  await createNamedBot(page, "Workspace helper");
  await page.route("**/rpc/threads/get", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { json?: { computer?: object } };
    if (body.json?.computer) Object.assign(body.json.computer, { backupUnreadable: true });
    await route.fulfill({ response, json: body });
  });
  await openBotPanel(page);
  const warning = page.getByTestId("computer-backup-warning");
  await warning.getByRole("button", { name: /Backup skipped/ }).click();
  await expect(warning.getByRole("button", { name: "Ask bot to check permissions" })).toBeVisible();
  await captureScreenshot(page, testInfo, "computer-backup-permissions");
});

test("a retrying computer can be closed and keeps booting without a stale error label", async ({
  page,
}, testInfo) => {
  await signup(page, `boot-leave-${Date.now()}@rakazo.test`, "password12", "Boot Leave");
  await completeOnboarding(page);
  await createNamedBot(page, "Team helper");
  await routeScreen(page);
  let staleError = true;
  await page.route("**/rpc/threads/get", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { json?: { computer?: { state?: string } } };
    if (staleError && body.json?.computer) {
      Object.assign(body.json.computer, {
        state: "error",
        backupLimit: {
          unit: "bytes",
          selected: 14 * 1024 ** 3,
          maximum: 12 * 1024 ** 3,
          groups: [{ kind: "archives", files: 1, bytes: 3 * 1024 ** 3 }],
        },
      });
    }
    await route.fulfill({ response, json: body });
  });
  const held: Route[] = [];
  await page.route("**/rpc/computer/boot", (route) => {
    held.push(route);
  });

  await openBotPanel(page);
  const preview = page.getByTestId("computer-preview");
  await expect(preview).toContainText("Computer failed to boot");
  const warning = page.getByRole("button", { name: /Backup skipped/ });
  await expect(warning).toContainText("14\u00a0GB / 12\u00a0GB");
  await captureScreenshot(page, testInfo, "computer-backup-limit");
  await warning.click();
  await expect(page.getByText(/Free at least 2\u00a0GB, starting with old archives/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Ask bot to clean up" })).toBeVisible();
  expect(held).toHaveLength(0);
  await warning.click();
  await expect(page.getByText("error", { exact: true })).toHaveCount(0);
  await preview.getByRole("button", { name: "Restart computer", exact: true }).click();
  await expect(preview).toContainText("Booting live desktop…");
  await preview.getByRole("button", { name: "Force restart computer", exact: true }).click();
  const restartConfirm = page.getByRole("alertdialog");
  await expect(restartConfirm).toContainText("Force restart computer?");
  await restartConfirm.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(restartConfirm).toHaveCount(0);
  await preview.hover();
  await preview.getByTestId("computer-preview-open").click();
  await expect.poll(() => held.length).toBe(1);

  const close = page.getByRole("button", { name: "Close computer" });
  await expect(close).toBeVisible();
  await expect(page.getByText("Booting live desktop…")).toBeVisible();
  await expect(page.getByText(/Booting up/)).toHaveCount(0);
  await captureScreenshot(page, testInfo, "computer-booting-inline");

  await page.keyboard.press("Escape");
  await expect(close).toHaveCount(0);
  await expect(preview).toContainText("Booting live desktop…");
  await expect(page.getByText("error", { exact: true })).toHaveCount(0);
  await captureScreenshot(page, testInfo, "computer-panel-retrying-boot");

  // Reopening shows the same boot without starting another one.
  await preview.hover();
  await preview.getByTestId("computer-preview-open").click();
  await expect(close).toBeVisible();
  await close.click();
  await expect(close).toHaveCount(0);
  expect(held).toHaveLength(1);

  staleError = false;
  const response = await held[0]!.fetch();
  await held[0]!.fulfill({ response });
  await expect(preview.locator("iframe")).toHaveAttribute("src", screenUrl);
  await expect(close).toHaveCount(0);
  // A thread refetch still inside the handler would otherwise read a response the closing page disposed.
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("the preview shows progress while a running computer's screen connects", async ({
  page,
}, testInfo) => {
  await signup(
    page,
    `screen-connecting-${Date.now()}@rakazo.test`,
    "password12",
    "Screen Connecting",
  );
  await completeOnboarding(page);
  await routeScreen(page);
  let holdScreen = true;
  const heldScreens: Route[] = [];
  await page.route("**/rpc/computer/screenUrl", (route) => {
    if (!holdScreen) return route.fallback();
    heldScreens.push(route);
  });
  let restartRequests = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/rpc/computer/restart") restartRequests += 1;
  });
  await rpc(page, "computer/boot", { botId: activeBotId(page) });
  await openBotPanel(page);
  const preview = page.getByTestId("computer-preview");
  await expect.poll(() => heldScreens.length).toBeGreaterThan(0);
  await expect(preview.getByText("Connecting to the screen…")).toBeVisible();
  await captureScreenshot(page, testInfo, "computer-connecting-screen");

  const restartConfirm = page.getByRole("alertdialog");
  await preview.getByRole("button", { name: "Computer actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Force restart computer", exact: true }).click();
  await expect(restartConfirm).toContainText("Force restart computer?");
  await restartConfirm.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(restartConfirm).toHaveCount(0);
  await expect(page.getByTestId("computer-chrome")).toHaveCount(0);
  await expect(preview.getByText("Connecting to the screen…")).toBeVisible();
  expect(restartRequests).toBe(0);

  holdScreen = false;
  await Promise.all(heldScreens.map((route) => route.fulfill({ json: { json: { url: null } } })));
  await expect(preview.getByRole("alert")).toContainText("Screen not connected");
  await captureScreenshot(page, testInfo, "computer-disconnected");
  await preview.getByRole("button", { name: "Computer actions" }).click();
  await expect(page.getByRole("menuitem", { name: "Force restart computer" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Restore last save" })).toBeVisible();
  await captureScreenshot(page, testInfo, "computer-recovery-menu");
  await page.keyboard.press("Escape");
  await preview.getByRole("button", { name: "Reconnect" }).click();
  await expect(preview.locator("iframe")).toHaveAttribute("src", screenUrl);

  await preview.hover();
  await preview.getByTestId("computer-preview-open").click();
  const chrome = page.getByTestId("computer-chrome");
  await expect(chrome).toBeVisible();
  const screen = page.locator('iframe[title="Bot screen"]');
  await expect(screen).toHaveAttribute("src", screenUrl);
  await chrome.getByRole("button", { name: "Computer actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Force restart computer", exact: true }).click();
  await expect(restartConfirm).toContainText("Force restart computer?");
  await restartConfirm.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(restartConfirm).toHaveCount(0);
  await expect(chrome).toBeVisible();
  await expect(screen).toHaveAttribute("src", screenUrl);
  expect(restartRequests).toBe(0);
});

test("opening a computer refreshes a stale booting snapshot", async ({ page }, testInfo) => {
  await signup(page, `boot-stale-${Date.now()}@rakazo.test`, "password12", "Boot Stale");
  await completeOnboarding(page);
  await rpc(page, "computer/boot", { botId: activeBotId(page) });
  await routeScreen(page);
  let stale = true;
  await page.route("**/rpc/threads/get", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { json?: { computer?: { state?: string } } };
    if (stale && body.json?.computer) body.json.computer.state = "booting";
    await route.fulfill({ response, json: body });
  });
  const boots: Route[] = [];
  await page.route("**/rpc/computer/boot", (route) => {
    boots.push(route);
  });
  await openBotPanel(page);
  const preview = page.getByTestId("computer-preview");
  await expect(preview).toContainText("Booting live desktop…");
  stale = false;
  await preview.hover();
  await preview.getByTestId("computer-preview-open").click();
  await expect(
    page.getByTestId("computer-chrome").getByRole("button", { name: "Take control", exact: true }),
  ).toBeVisible();
  await expect(page.locator('iframe[title="Bot screen"]')).toHaveAttribute("src", screenUrl);
  expect(boots).toHaveLength(0);
  await captureScreenshot(page, testInfo, "computer-open-refreshed-boot");
  await page.unrouteAll({ behavior: "wait" });
});

test("opening a computer the server reports as booting does not start a second boot", async ({
  page,
}) => {
  await signup(page, `boot-server-${Date.now()}@rakazo.test`, "password12", "Boot Server");
  await completeOnboarding(page);
  // Another tab or the phone started this computer; the server reports it booting.
  await page.route("**/rpc/threads/get", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { json?: { computer?: { state?: string } } };
    if (body.json?.computer) body.json.computer.state = "booting";
    await route.fulfill({ response, json: body });
  });
  const boots: Route[] = [];
  await page.route("**/rpc/computer/boot", (route) => {
    boots.push(route);
  });

  await openBotPanel(page);
  const preview = page.getByTestId("computer-preview");
  await expect(preview).toContainText("Booting live desktop…");
  const bootsBefore = boots.length;
  await preview.hover();
  await preview.getByTestId("computer-preview-open").click();
  await expect(page.getByRole("button", { name: "Close computer" })).toBeVisible();
  await expect(page.getByText("Booting live desktop…").first()).toBeVisible();
  expect(boots).toHaveLength(bootsBefore);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await page.unrouteAll({ behavior: "wait" });
});

test("Reconnect clears a failed takeover on a running computer", async ({ page }) => {
  await signup(page, `boot-takeover-${Date.now()}@rakazo.test`, "password12", "Boot Takeover");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  await rpc(page, "computer/boot", { botId });
  await expect(rpc<{ state: string }>(page, "computer/status", { botId })).resolves.toMatchObject({
    state: "running",
  });
  await routeScreen(page);
  await page.route("**/rpc/computer/takeover", (route) =>
    route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({
        json: {
          defined: false,
          code: "INTERNAL_SERVER_ERROR",
          status: 500,
          message: "Takeover failed",
        },
      }),
    }),
  );

  await openBotPanel(page);
  const preview = page.getByTestId("computer-preview");
  await expect(preview.locator("iframe")).toHaveAttribute("src", screenUrl);
  await preview.hover();
  await preview.getByTestId("computer-preview-open").click();
  const screen = page.locator('iframe[title="Bot screen"]');
  await expect(screen).toHaveAttribute("src", screenUrl);
  await page
    .getByTestId("computer-chrome")
    .getByRole("button", { name: "Take control", exact: true })
    .click();
  const alert = page.getByRole("alert");
  await expect(alert).toContainText("Takeover failed");
  await expect(screen).toHaveCount(0);

  await alert.getByRole("button", { name: "Reconnect" }).click();
  await expect(screen).toHaveAttribute("src", screenUrl);
  await expect(page.getByRole("alert")).toHaveCount(0);
});
