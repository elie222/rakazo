import type { Page, Request } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { CONNECTION_LABEL_MAX_LENGTH } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import {
  activeBotId,
  captureScreenshot,
  chooseOption,
  completeOnboarding,
  createBotFromPicker,
  openBotPanel,
  openEmailSignIn,
  realSandboxTimeout,
  rpc,
  signup,
} from "./helpers/helpers";

function sidebarBotButton(page: Page, name: RegExp | string) {
  return page.locator("[data-sidebar-group] [data-roster-bot-id]").filter({
    has: page.locator("[data-roster-bot-name]").filter({ hasText: name }),
  });
}

test("takeover, routine, plugins, and export are reachable", async ({ page }, testInfo) => {
  const stamp = Date.now();
  await signup(page, `flow-${stamp}@rakazo.test`, "password12", "Flow");
  await completeOnboarding(page);

  const composer = page.getByPlaceholder(/Message/);
  await composer.fill("install the gsc cli and sign in");
  await page.keyboard.press("Enter");
  await expect(
    page.getByText(/handing you the computer|sign in to continue|protected input/i).first(),
  ).toBeVisible({ timeout: realSandboxTimeout(90_000, 30_000) });
  await expect
    .poll(() => threadRunStatus(page), {
      timeout: realSandboxTimeout(90_000, 30_000),
      message: "the protected-input run must be ready for takeover",
    })
    .toBe("waiting_takeover");
  // The chat card has its own Skip and I'm done; these steps answer from the computer.
  const chrome = page.getByTestId("computer-chrome");
  const computerCard = page.getByTestId("computer-card");
  await expect(computerCard).toBeVisible();
  await expect(computerCard.getByText("Needs you", { exact: true })).toBeVisible();
  await expect(computerCard.getByTestId("computer-card-open")).toBeVisible();
  await captureScreenshot(page, testInfo, "08-protected-input-request");
  await computerCard.getByTestId("computer-card-open").click();
  await expect(page.getByRole("button", { name: "Close computer" })).toBeVisible();
  await expect(chrome.getByRole("button", { name: "Skip", exact: true })).toBeVisible();
  await expect(chrome.getByRole("button", { name: "I’m done", exact: true })).toBeVisible();
  if (process.env.SANDBOX_PROVIDER === "boat") await waitForBoatFramebuffer(page);
  await captureScreenshot(page, testInfo, "09-computer-takeover-outcomes");
  await chrome.getByRole("button", { name: "I’m done", exact: true }).click();
  await expect(page.getByRole("button", { name: "Close computer" })).toBeVisible();
  await page.getByRole("button", { name: "Close computer" }).click();
  await expect(page.getByText(/signed in|session stays/i).first()).toBeVisible({
    timeout: realSandboxTimeout(90_000, 30_000),
  });

  await composer.fill("sign in again so I can skip this time");
  await page.keyboard.press("Enter");
  await expect
    .poll(() => threadRunStatus(page), {
      timeout: realSandboxTimeout(90_000, 30_000),
      message: "the second protected-input run must be ready for takeover",
    })
    .toBe("waiting_takeover");
  // Reopen the bot panel so Open sees a refreshed computer status.
  const sidePanel = page.getByTestId("side-panel");
  const pill = page.getByTestId("bot-settings-trigger");
  if ((await pill.getAttribute("aria-expanded")) === "true") {
    await pill.click();
    await expect(sidePanel).toHaveAttribute("data-panel", "closed");
  }
  await openBotPanel(page);
  await expect(sidePanel).toHaveAttribute("data-panel", "settings");
  await expect(sidePanel).toHaveCSS("width", "384px");
  const [mainBox, panelBox] = await Promise.all([
    page.locator("main").boundingBox(),
    sidePanel.boundingBox(),
  ]);
  expect(mainBox).not.toBeNull();
  expect(panelBox).not.toBeNull();
  expect((mainBox?.x ?? 0) + (mainBox?.width ?? 0)).toBeLessThanOrEqual(panelBox?.x ?? 0);
  await sidePanel.getByTestId("computer-preview").hover();
  const openComputer = sidePanel.getByTestId("computer-preview-open");
  await expect(openComputer).toBeVisible({ timeout: 30_000 });
  await openComputer.click();
  await page
    .getByTestId("computer-chrome")
    .getByRole("button", { name: "Take control", exact: true })
    .click();
  await expect(page.getByRole("button", { name: "Close computer" })).toBeVisible();
  await chrome.getByRole("button", { name: "Skip", exact: true }).click();
  await expect(page.getByRole("button", { name: "Close computer" })).toBeVisible();
  await page.getByRole("button", { name: "Close computer" }).click();
  await expect(page.getByText(/login was skipped/i).last()).toBeVisible({
    timeout: realSandboxTimeout(90_000, 30_000),
  });
  await captureScreenshot(page, testInfo, "09a-computer-takeover-skipped");

  await openBotPanel(page);
  await page.getByTestId("routine-create-button").click();
  await page.getByLabel("Name").fill("Monday briefing");
  await page
    .getByLabel("Instruction")
    .fill("write a file in your home called notes/result.txt that says routine-ok");
  await page.getByRole("button", { name: "Add trigger" }).click();
  await page.getByRole("menuitem", { name: "On a schedule" }).press("ArrowRight");
  await page.getByRole("menuitem", { name: "Every day", exact: true }).click();
  const savedRoutine = page.waitForResponse(
    (response) => response.url().includes("/rpc/routines/create") && response.ok(),
  );
  await page.getByRole("button", { name: "Save" }).click();
  await savedRoutine;
  await expect(page.getByRole("button", { name: "Save" })).toBeEnabled();
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await expect(page.getByText("Monday briefing", { exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "10-routine-created");

  let releaseCatalog!: () => void;
  const catalogGate = new Promise<void>((resolve) => {
    releaseCatalog = resolve;
  });
  await page.route("**/rpc/connections/catalog", async (route) => {
    await catalogGate;
    await route.continue();
  });
  await page.getByRole("button", { name: "Connect apps", exact: true }).click();
  const catalogSpinner = page.getByRole("status", { name: "Loading integrations…" });
  const featured = page.getByTestId("featured-connectors");
  try {
    await expect(catalogSpinner).toBeVisible();
    await expect(featured).toBeHidden();
    await expect(page.getByPlaceholder("Search apps")).toBeDisabled();
    await expect(page.getByText("Not in the plugin catalog", { exact: true })).toBeHidden();
    await captureScreenshot(page, testInfo, "11-plugins-loading");
  } finally {
    releaseCatalog();
  }
  await expect(catalogSpinner).toBeHidden();
  await expect(page.getByPlaceholder("Search apps")).toBeEnabled();
  await expect(featured).toContainText(
    /Gmail[\s\S]*Google Calendar[\s\S]*Google Drive[\s\S]*Slack[\s\S]*Notion/,
  );
  await expect(page.getByText("GitHub", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Add custom", exact: true })).toBeVisible();
  await expect(page.getByRole("menuitem")).toHaveCount(0);
  await expect(page.getByText("Tool sources", { exact: true })).toBeHidden();
  await captureScreenshot(page, testInfo, "11-plugins-catalog");

  // Nearest ancestor with an Add/Added control (featured tile or catalog row).
  const gmailRow = featured
    .getByText("Gmail", { exact: true })
    .locator("xpath=ancestor::*[.//button][1]");
  await gmailRow.getByRole("button", { name: "Add Gmail", exact: true }).click();
  await expect(gmailRow.getByRole("button", { name: "Added: Gmail", exact: true })).toBeVisible();
  await expect(page.getByTestId("connection-tile-gmail")).toBeVisible();
  await captureScreenshot(page, testInfo, "11a-connected-plugins");

  await gmailRow.getByRole("button", { name: "Added: Gmail", exact: true }).click();
  const detail = page.getByTestId("connection-detail");
  await expect(detail).toBeVisible();
  await expect(page.getByTestId("connection-accounts")).toBeVisible();
  await expect(page.getByTestId("connection-tools")).toBeVisible();

  await detail.getByRole("button", { name: "Add another", exact: true }).click();
  await expect(detail.getByLabel("Account label")).toHaveCount(2);
  const accountName = "Work account ".padEnd(CONNECTION_LABEL_MAX_LENGTH, "x");
  const accountLabel = detail.getByLabel("Account label").nth(1);
  await accountLabel.clear();
  await accountLabel.pressSequentially(`${accountName}overflow`);
  await expect(accountLabel).toHaveValue(accountName);
  const windowKeys = await page.evaluateHandle(() => {
    const keys: string[] = [];
    window.addEventListener("keydown", (event) => keys.push(event.key));
    return keys;
  });
  // These synthetic keyboard events exercise the browser event flags; they do not start an OS IME.
  for (const composition of [{ isComposing: true }, { keyCode: 229 }]) {
    await accountLabel.dispatchEvent("keydown", { key: "Enter", ...composition });
    await accountLabel.dispatchEvent("keydown", { key: "Escape", ...composition });
    expect(await windowKeys.evaluate((keys) => keys.includes("Escape"))).toBe(false);
    await expect(accountLabel).toBeFocused();
  }
  const renamed = page.waitForResponse(
    (response) => response.url().includes("connections/rename") && response.ok(),
  );
  await accountLabel.press("Enter");
  await renamed;
  await expect(detail.getByLabel("Account label").nth(1)).toHaveValue(accountName);
  await captureScreenshot(page, testInfo, "11a2-multi-account-plugins");

  await expect(detail.getByText("Send email", { exact: true })).toBeHidden();
  await detail.getByRole("button", { name: "Other actions", exact: true }).click();
  const permission = detail.getByRole("combobox", { name: "Send email", exact: true });
  await expect(permission).toHaveText("Default");
  await permission.click();
  await page.getByRole("option", { name: "Block", exact: true }).click();
  await expect(permission).toHaveText("Block");
  await captureScreenshot(page, testInfo, "11a3-plugin-tools");

  await page.getByRole("button", { name: "Close integrations" }).click();
  await page.getByRole("button", { name: "Connect apps", exact: true }).click();
  await expect(page.getByPlaceholder("Search apps")).toBeVisible();
  const gmailTileAgain = page.getByTestId("connection-tile-gmail");
  await expect(
    gmailTileAgain.getByRole("button", { name: "Added: Gmail", exact: true }),
  ).toBeVisible();
  await gmailTileAgain.click();
  const detailAgain = page.getByTestId("connection-detail");
  await expect(detailAgain.getByLabel("Account label")).toHaveCount(2);
  await expect(detailAgain.getByLabel("Account label").nth(1)).toHaveValue(accountName);

  await detailAgain.getByRole("button", { name: "Remove", exact: true }).last().click();
  await expect(detailAgain.getByLabel("Account label")).toHaveCount(1);
  await detailAgain.getByRole("button", { name: "Other actions", exact: true }).click();
  const reopenedPermission = detailAgain.getByRole("combobox", { name: "Send email", exact: true });
  await expect(reopenedPermission).toHaveText("Block");
  await reopenedPermission.click();
  await page.getByRole("option", { name: "Default", exact: true }).click();
  await expect(reopenedPermission).toHaveText("Default");

  await detailAgain.getByRole("button", { name: "Uninstall", exact: true }).click();
  await expect(page.getByTestId("connection-detail")).toHaveCount(0);
  const gmailRowEmpty = page
    .getByTestId("featured-connectors")
    .getByText("Gmail", { exact: true })
    .locator("xpath=ancestor::*[.//button][1]");
  await expect(gmailRowEmpty.getByRole("button", { name: "Add Gmail", exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "11b-connected-plugins-empty");

  const linearRow = page
    .getByText("Linear", { exact: true })
    .locator("xpath=ancestor::*[.//button][1]");
  const connectPopup = page.waitForEvent("popup");
  await linearRow.getByRole("button", { name: "Add Linear", exact: true }).click();
  const popup = await connectPopup;
  await popup.close();
  await expect(linearRow.getByRole("button", { name: "Added: Linear", exact: true })).toBeVisible();
  // This is Linear's first detail open, so a cached successful read cannot bypass the mock.
  const toolsRoute = "**/rpc/connections/tools";
  const toolsResponse = deferred<void>();
  await page.route(toolsRoute, async (route) => {
    if (route.request().postDataJSON()?.json?.provider !== "linear") {
      await route.fallback();
      return;
    }
    await toolsResponse.promise;
    await route.fulfill({
      status: 500,
      json: {
        json: {
          defined: false,
          code: "INTERNAL_SERVER_ERROR",
          status: 500,
          message: "Internal server error",
        },
      },
    });
  });
  const linearDetail = page.getByTestId("connection-detail");
  try {
    await linearRow.getByRole("button", { name: "Added: Linear", exact: true }).click();
    await expect(
      linearDetail.getByRole("status", { name: "Loading tool permissions…" }),
    ).toBeVisible();
    await captureScreenshot(page, testInfo, "11b2-plugin-tools-loading");
  } finally {
    toolsResponse.resolve();
  }
  await expect(linearDetail.getByRole("alert")).toHaveText("Could not load permissions");
  await expect(linearDetail.getByTestId("connection-tools")).toBeHidden();
  await captureScreenshot(page, testInfo, "11b3-plugin-tools-unavailable");
  await page.unroute(toolsRoute);
  await linearDetail.getByRole("button", { name: "Uninstall", exact: true }).click();
  await expect(page.getByTestId("connection-detail")).toHaveCount(0);
  await expect(linearRow.getByRole("button", { name: "Add Linear", exact: true })).toBeVisible();

  // The Add menu lists custom source kinds before the direct MCP presets.
  await page.getByRole("button", { name: "Add custom", exact: true }).click();
  const addItems = page.getByRole("menuitem");
  await expect(addItems).toHaveText([
    "MCP server",
    "OpenAPI",
    "GraphQL",
    // Only editable-URL presets appear in the Add menu; fixed-URL apps live in the main list.
    "Executor",
    "T3 Code",
    "From GitHub",
    "Browse MCP servers",
    "Search by domain",
  ]);
  await captureScreenshot(page, testInfo, "01-graphql-advanced-order");
  await page.getByRole("menuitem", { name: "Search by domain", exact: true }).click();

  const feed = page.getByTestId("integrations-catalog-feed");
  await feed.getByRole("textbox", { name: "Integration domain" }).fill("github.com");
  await feed.getByRole("button", { name: "Search", exact: true }).click();
  await expect(feed.getByText("GitHub", { exact: true })).toBeVisible();
  await expect(feed.getByRole("button", { name: "MCP Add", exact: true })).toBeVisible();
  await expect(feed.getByRole("button", { name: "OPENAPI Add", exact: true })).toBeVisible();
  await expect(feed.getByRole("button", { name: "GRAPHQL Manual", exact: true })).toBeDisabled();
  await expect(feed.getByRole("button", { name: "CLI Manual", exact: true })).toBeDisabled();
  // Editing the query must drop prior results so a stale Add cannot run for the old domain.
  await feed.getByRole("textbox", { name: "Integration domain" }).fill("gitlab.com");
  await expect(feed.getByText("GitHub", { exact: true })).toBeHidden();
  await feed.getByRole("textbox", { name: "Integration domain" }).fill("github.com");
  await feed.getByRole("button", { name: "Search", exact: true }).click();
  await expect(feed.getByText("GitHub", { exact: true })).toBeVisible();
  // The failure and empty-answer live regions stay mounted, and stay silent while results show.
  await expect(feed.getByRole("alert")).toBeEmpty();
  await expect(feed.getByRole("status")).toBeEmpty();
  await captureScreenshot(page, testInfo, "11c-catalog-feed");

  await feed.getByRole("button", { name: "MCP Add", exact: true }).click();
  const form = page.getByTestId("integrations-source-form");
  await expect(page.getByLabel("Server name", { exact: true })).toHaveValue("GitHub");
  await expect(page.getByLabel("Server URL", { exact: true })).toHaveValue(
    "https://mcp.example.test/mcp",
  );
  await expect(page.getByLabel("Authentication", { exact: true })).toHaveText("Bearer token");
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await expect(page.getByTestId("integrations-catalog-feed")).toBeVisible();
  await page
    .getByTestId("integrations-catalog-feed")
    .getByRole("button", { name: "Back", exact: true })
    .click();

  const addSource = async (item: string) => {
    await page.getByRole("button", { name: "Add custom", exact: true }).click();
    await page.getByRole("menuitem", { name: item, exact: true }).click();
  };
  const toolSources = page.getByTestId("tool-sources");

  async function addRemoteServer(name: string, endpoint: string, token?: string) {
    await addSource("MCP server");
    const dialog = page.getByRole("dialog", { name: "MCP servers", exact: true });
    await dialog.getByLabel("Server name").fill(name);
    await dialog.getByLabel("Server URL").fill(endpoint);
    if (token) {
      await chooseOption(dialog.getByLabel("Authentication", { exact: true }), "Bearer token");
      await dialog.getByLabel("Bearer token", { exact: true }).fill(token);
    }
    await dialog.getByRole("button", { name: "Add server", exact: true }).click();
    await expect(dialog.getByTestId("mcp-server").filter({ hasText: name })).toContainText(
      endpoint,
    );
    await dialog.getByRole("button", { name: "Close MCP servers" }).click();
    await page.getByRole("button", { name: "Connect apps", exact: true }).click();
  }
  await addRemoteServer("Browser MCP", "https://mcp.example.test/mcp");

  await addSource("OpenAPI");
  await form.getByLabel("Name", { exact: true }).fill("Browser API");
  await form.getByLabel("URL", { exact: true }).fill("https://api.example.test/openapi.json");
  await chooseOption(form.getByLabel("Authentication", { exact: true }), "Bearer token");
  await form.getByLabel("Credential", { exact: true }).fill("fake-openapi-browser-credential");
  await form.getByRole("button", { name: "Verify and add", exact: true }).click();
  await expect(toolSources.getByText(/OpenAPI\s*https:\/\/api\.example\.test\/v1/)).toBeVisible();

  // Executor signs in on its hosted address (editable for a self-hosted one); no token to paste.
  await addSource("Executor");
  await expect(form.getByLabel("Name", { exact: true })).toHaveValue("Executor");
  await expect(form.getByLabel("URL", { exact: true })).toHaveValue("https://mcp.executor.sh/mcp");
  await expect(form.getByLabel("Bearer token", { exact: true })).toHaveCount(0);
  await expect(form.getByRole("button", { name: "Save and sign in", exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "11c-executor-sign-in");
  await form.getByRole("button", { name: "Back", exact: true }).click();

  // An Executor access token still connects as an ordinary MCP server.
  await addRemoteServer(
    "Executor",
    "https://executor.example.test/mcp",
    "fake-executor-browser-credential",
  );
  await page.getByRole("button", { name: /^\d+ connected$/ }).click();
  await expect(page.getByTestId("registered-mcp-servers")).toContainText("Executor");
  await captureScreenshot(page, testInfo, "11d-provider-emulators");

  await addSource("GraphQL");
  await form.getByLabel("Name", { exact: true }).fill("Browser GraphQL");
  await form.getByLabel("URL", { exact: true }).fill("https://graphql.example.test/graphql");
  await form.getByRole("button", { name: "Verify and add", exact: true }).click();
  await expect(
    toolSources.getByText(/GraphQL\s*https:\/\/graphql\.example\.test\/graphql/),
  ).toBeVisible();
  // Each Remove button is described by its own source name, so identical buttons tell apart.
  await expect(
    toolSources
      .getByTestId("tool-source")
      .filter({ hasText: "Browser API" })
      .getByRole("button", { name: "Remove", exact: true }),
  ).toHaveAccessibleDescription("Browser API");
  await captureScreenshot(page, testInfo, "02-graphql-installed");

  await page.getByRole("button", { name: "Close integrations" }).click();

  await sidebarBotButton(page, /^Rakazo/).click();
  await openBotPanel(page);
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Export" }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/rakazo-export\.json/i);
  await page.getByRole("button", { name: "Close panel" }).click();

  await sidebarBotButton(page, /^Rakazo$/).click({ button: "right" });
  const botMenu = page.getByRole("menu", { name: "Actions for Rakazo" });
  await expect(botMenu.getByRole("menuitem", { name: "Archive" })).toBeVisible();
  await botMenu.getByRole("menuitem", { name: "Delete" }).click();
  await expect(page.getByRole("radio", { name: /Keep memories/ })).toBeChecked();
  await expect(page.getByRole("radio", { name: /Delete memories too/ })).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  await captureScreenshot(page, testInfo, "12-bot-settings");
});

test("sign-in, spawn, and stop work in the shell", async ({ page }, testInfo) => {
  const browserErrors: string[] = [];
  const failedRequests: string[] = [];
  const shellReads = new Set([
    "/rpc/messaging/installations/list",
    "/rpc/models/credentials",
    "/rpc/models/list",
    "/rpc/routines/list",
    "/rpc/skills/list",
    "/rpc/collections/list",
  ]);
  const abortedReads = new Set<string>();
  const readKey = (request: Request) => JSON.stringify([request.url(), request.postData()]);
  page.on("response", (response) => {
    if (response.ok() && shellReads.has(new URL(response.url()).pathname)) {
      abortedReads.delete(readKey(response.request()));
    }
  });
  page.on("pageerror", (error) => browserErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") browserErrors.push(message.text());
  });
  page.on("requestfailed", (request) => {
    // Switching bots closes the previous thread stream. Leaving the page also closes
    // notification streams and can cancel a voice status read the shell starts again.
    // Refetching can replace in-flight account and skill reads. Resizing across the mobile
    // breakpoint remounts the sidebar, cancelling its pins, checklist and limits reads.
    const pathname = new URL(request.url()).pathname;
    // A replacement shell read must succeed before we accept a cancelled lookup for the same input.
    if (shellReads.has(pathname) && request.failure()?.errorText === "net::ERR_ABORTED") {
      abortedReads.add(readKey(request));
      return;
    }
    if (
      (pathname === "/rpc/threads/subscribe" ||
        pathname === "/rpc/notifications/subscribe" ||
        pathname === "/rpc/notifications/subscribeCalls" ||
        pathname === "/rpc/me" ||
        pathname === "/rpc/agentSkills/list" ||
        pathname === "/rpc/skills/list" ||
        pathname === "/rpc/voice/status" ||
        pathname === "/rpc/pins/list" ||
        pathname === "/rpc/onboarding/checklist" ||
        pathname === "/rpc/usage/limits") &&
      request.failure()?.errorText === "net::ERR_ABORTED"
    )
      return;
    failedRequests.push(
      `${request.method()} ${request.url()} ${request.failure()?.errorText ?? ""}`,
    );
  });
  const stamp = Date.now();
  const email = `shell-${stamp}@rakazo.test`;
  await signup(page, email, "password12", "Shell");
  await completeOnboarding(page);
  // Stay in the shell so a full navigation cannot cancel onboarding requests.
  await createBotFromPicker(page, { name: "Coordinator" });
  await expect(page.getByPlaceholder("Message Coordinator")).toBeEditable();
  await page.evaluate(() => {
    Object.defineProperty(globalThis.crypto, "randomUUID", {
      value: undefined,
      configurable: true,
    });
  });

  const composer = page.locator('textarea[name="chat-message"]');
  await composer.fill("spawn a bot named Scout to research venues");
  await page.keyboard.press("Enter");
  await expect(sidebarBotButton(page, /Scout/)).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByTestId("bot-mention").filter({ hasText: "Scout" })).toBeVisible({
    timeout: 30_000,
  });
  await captureScreenshot(page, testInfo, "13-spawned-bot");

  await page
    .locator("[data-sidebar-group]")
    .getByRole("button", { name: /^Rakazo/ })
    .click();
  await expect(composer).toHaveAttribute("placeholder", "Message Rakazo");
  await composer.fill("keep working until I stop you");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await expect(composer).toHaveAttribute("placeholder", "Message Rakazo");
  await expect(page.getByTestId("call-button")).toBeVisible();
  const holdToTalk = page
    .getByTestId("composer-bar")
    .getByRole("button", { name: "Hold to talk", exact: true });
  await expect(holdToTalk).toBeVisible();
  await composer.fill("Use the newer report and keep the answer short.");
  await expect(holdToTalk).toBeVisible();
  // Stop can arrive over the live stream before the first send returns; Send stays disabled
  // until then, and Tab would skip it.
  await expect(page.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
  await composer.press("Tab");
  await expect(
    page.getByTestId("composer-bar").getByRole("button", { name: /^Model/ }),
  ).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(holdToTalk).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Send", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(
    page.getByTestId("transcript").getByText("Use the newer report and keep the answer short."),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "14-active-bot-work");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByTestId("call-button")).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  await expect(composer).toHaveAttribute("placeholder", "Message Rakazo");
  await captureScreenshot(page, testInfo, "14-active-bot-work-mobile");
  await page.setViewportSize({ width: 1280, height: 720 });
  expect(browserErrors).toEqual([]);
  expect(failedRequests).toEqual([]);
  expect(abortedReads.size, "The shell did not recover all cancelled reads").toBe(0);
  let releaseStopRequest: () => void = () => undefined;
  let markStopRequestStarted: () => void = () => undefined;
  const stopRequestStarted = new Promise<void>((resolve) => {
    markStopRequestStarted = resolve;
  });
  await page.route("**/rpc/threads/stop", async (route) => {
    markStopRequestStarted();
    await new Promise<void>((release) => {
      releaseStopRequest = release;
    });
    await route.continue();
  });
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await stopRequestStarted;
  await expect(page.getByTestId("call-button")).toBeDisabled();
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeDisabled();
  releaseStopRequest();
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0, {
    timeout: 30_000,
  });
  await expect(page.getByTestId("call-button")).toBeVisible();

  await page.context().clearCookies();
  await page.goto("/sign-in");
  await openEmailSignIn(page);
  await page.getByPlaceholder("Your email address").fill(email);
  await page.getByPlaceholder("Password").fill("password12");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.waitForURL(/\/app/, { timeout: 20_000 });
  await expect(sidebarBotButton(page, /^Rakazo/)).toBeVisible();
  await expect(sidebarBotButton(page, /Scout/)).toBeVisible();
  await captureScreenshot(page, testInfo, "15-restored-session");
});

async function threadRunStatus(page: Page) {
  const result = await rpc<{ run?: { status?: string } | null }>(page, "threads/get", {
    botId: activeBotId(page),
  });
  return result.run?.status ?? "idle";
}

async function waitForBoatFramebuffer(page: Page) {
  await expect
    .poll(
      async () => {
        for (const frame of page.frames()) {
          if (frame === page.mainFrame()) continue;
          const canvas = frame.locator("canvas").first();
          if ((await canvas.count()) === 0) continue;
          const ready = await canvas
            .evaluate((element) => {
              const framebuffer = element as HTMLCanvasElement;
              return framebuffer.width > 0 && framebuffer.height > 0;
            })
            .catch(() => false);
          if (ready) return true;
        }
        return false;
      },
      { timeout: 60_000, message: "the Boat noVNC framebuffer must be ready" },
    )
    .toBe(true);
}
