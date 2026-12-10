import type { Locator, Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, openNewSpace, signup } from "../helpers/helpers";

function isPresented(error: Locator) {
  return error.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const topElement = document.elementFromPoint(
      rect.left + rect.width / 2,
      rect.top + rect.height / 2,
    );
    return topElement === element || (topElement !== null && element.contains(topElement));
  });
}

function seenRunErrorCount(page: Page) {
  return page.evaluate(() => {
    let count = 0;
    for (let index = 0; index < localStorage.length; index += 1) {
      if (localStorage.key(index)?.startsWith("rakazo:seen-run-error:")) count += 1;
    }
    return count;
  });
}

test("a failed run is visible once without returning after reload", async ({ page }, testInfo) => {
  const stamp = Date.now();
  await signup(page, `run-failure-${stamp}@rakazo.test`, "password12", "Run Failure");
  await completeOnboarding(page);

  // "fail this run" makes the scripted runtime throw, so the run fails the same way a
  // real provider error would, without depending on how models are configured.
  await page.getByPlaceholder(/^Message /).fill("fail this run");
  await page.getByRole("button", { name: "Send" }).click();

  const error = page.getByTestId("composer-error");
  await expect(error).toBeVisible({ timeout: 30_000 });
  await expect(error).toContainText("The model provider returned an error.");
  const details = error.getByRole("button", { name: "Details" });
  await details.focus();
  await expect(details).toBeFocused();
  await details.press("Enter");
  await expect(error.locator("pre")).toBeVisible();
  await expect(error.locator("pre")).toHaveText("Scripted run failure");
  await captureScreenshot(page, testInfo, "run-error-details-expanded");
  await details.click();
  await expect(error.locator("pre")).toBeHidden();
  await captureScreenshot(page, testInfo, "new-run-error-visible");

  await page.reload();
  await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");
  await expect(
    page.getByTestId("transcript").getByText("fail this run", { exact: true }),
  ).toBeVisible();
  await expect(error).toBeHidden();
  await captureScreenshot(page, testInfo, "seen-run-error-hidden-after-reload");

  await page.getByPlaceholder(/^Message /).fill("fail this run");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(error).toBeVisible({ timeout: 30_000 });
  await expect(error).toContainText("The model provider returned an error.");

  const dismissError = page.getByTestId("composer-error-dismiss");
  await dismissError.focus();
  await expect(dismissError).toBeFocused();
  await dismissError.press("Enter");
  await expect(error).toBeHidden();
  await expect(page.getByPlaceholder(/^Message /)).toBeFocused();
});

test("a covered run error is not remembered until it is presented", async ({ page }, testInfo) => {
  const stamp = Date.now();
  await signup(page, `covered-run-failure-${stamp}@rakazo.test`, "password12", "Covered Failure");
  await completeOnboarding(page);
  await page.setViewportSize({ width: 390, height: 844 });

  await page.getByPlaceholder(/^Message /).fill("fail this run");
  const sendButton = await page.getByRole("button", { name: "Send" }).elementHandle();
  if (!sendButton) throw new Error("Send button not found");
  await page.getByRole("button", { name: "Open navigation" }).click();
  await expect(page.getByRole("button", { name: "Close navigation" })).toBeVisible();
  await expect(page.locator("main")).toHaveAttribute("aria-hidden", "true");
  await expect(page.locator("main")).toHaveJSProperty("inert", true);
  await sendButton.evaluate((button) => (button as HTMLButtonElement).click());

  const error = page.getByTestId("composer-error");
  await expect(error).toContainText("The model provider returned an error.", { timeout: 30_000 });
  expect(await isPresented(error)).toBe(false);
  await captureScreenshot(page, testInfo, "run-error-covered-by-mobile-navigation");
  await page.reload();
  await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");
  await expect(error).toBeVisible();
  expect(await isPresented(error)).toBe(true);
  await captureScreenshot(page, testInfo, "covered-run-error-presented-after-reload");

  await page.reload();
  await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");
  await expect(error).toBeHidden();

  const recordedErrorCount = await seenRunErrorCount(page);
  await page.getByPlaceholder(/^Message /).fill("fail this run");
  const nextSendButton = await page.getByRole("button", { name: "Send" }).elementHandle();
  if (!nextSendButton) throw new Error("Send button not found");
  await page.getByRole("button", { name: "Open navigation" }).click();
  await nextSendButton.evaluate((button) => (button as HTMLButtonElement).click());
  await expect(error).toContainText("The model provider returned an error.", { timeout: 30_000 });

  await page.getByRole("button", { name: "Close navigation" }).click();
  await expect.poll(() => isPresented(error)).toBe(true);
  await expect.poll(() => seenRunErrorCount(page)).toBe(recordedErrorCount + 1);
  await captureScreenshot(page, testInfo, "covered-run-error-presented-after-drawer-close");

  await page.reload();
  await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");
  await expect(error).toBeHidden();

  await page.getByRole("button", { name: "Open navigation" }).click();
  await expect(page.locator("main")).toHaveJSProperty("inert", true);
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect(page.locator("main")).not.toHaveAttribute("aria-hidden", "true");
  await expect(page.locator("main")).toHaveJSProperty("inert", false);
  await page.getByPlaceholder(/^Message /).fill("fail this run");
  const modalSendButton = await page.getByRole("button", { name: "Send" }).elementHandle();
  if (!modalSendButton) throw new Error("Send button not found");
  await openNewSpace(page);
  const newSpaceDialog = page.getByRole("dialog", { name: "New space" });
  await expect(newSpaceDialog).toBeVisible();
  await modalSendButton.evaluate((button) => (button as HTMLButtonElement).click());
  await expect(error).toContainText("The model provider returned an error.", { timeout: 30_000 });
  expect(await isPresented(error)).toBe(false);
  await expect.poll(() => seenRunErrorCount(page)).toBe(recordedErrorCount + 1);

  await newSpaceDialog.getByRole("button", { name: "Cancel" }).click();
  await expect(newSpaceDialog).toHaveCount(0);
  await expect.poll(() => isPresented(error)).toBe(true);
  await expect.poll(() => seenRunErrorCount(page)).toBe(recordedErrorCount + 2);
  await page.reload();
  await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");
  await expect(error).toBeHidden();
});

test("an operator usage cap explains the pause without offering a billing upgrade", async ({
  page,
}, testInfo) => {
  await signup(page, `usage-cap-${Date.now()}@rakazo.test`, "password12", "Usage Limit");
  await completeOnboarding(page);
  // Use the normal failure fixture and replace only the server's error message.
  await page.route("**/rpc/threads/get", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { json?: { run?: { error?: string | null } } };
    if (body.json?.run?.error)
      body.json.run.error = "Usage limit reached. Contact support to continue.";
    await route.fulfill({ response, json: body });
  });
  await page.getByPlaceholder(/^Message /).fill("fail this run");
  await page.getByRole("button", { name: "Send" }).click();
  const error = page.getByTestId("composer-error");
  await expect(error).toContainText("Usage limit reached. Contact support to continue.", {
    timeout: 30_000,
  });
  await expect(error.getByTestId("composer-error-action")).toBeHidden();
  await captureScreenshot(page, testInfo, "model-credit-usage-cap");
});

test("a retryable failure offers Try again on the original message", async ({ page }, testInfo) => {
  await signup(page, `run-retry-${Date.now()}@rakazo.test`, "password12", "Run Retry");
  await completeOnboarding(page);
  // The normal failure fixture supplies the run and its sender. Simulate the worker's
  // eligibility flag so the scripted runtime need not emulate a transient model error.
  let failedRunId: string | undefined;
  await page.route("**/rpc/threads/get", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      json?: { run?: { id: string; status: string; error: string | null; retryable?: boolean } };
    };
    const run = body.json?.run;
    if (run?.status === "failed") {
      failedRunId = run.id;
      run.error = "The model provider took too long to respond.";
      run.retryable = true;
    }
    await route.fulfill({ response, json: body });
  });
  await page.route("**/rpc/threads/retry", (route) =>
    route.fulfill({ json: { json: { runId: "retry-run" } } }),
  );
  const prompt = "fail this run";
  await page.getByPlaceholder(/^Message /).fill(prompt);
  await page.getByRole("button", { name: "Send" }).click();
  const retry = page.getByTestId("composer-error").getByRole("button", { name: "Try again" });
  await expect(retry).toBeVisible({ timeout: 30_000 });
  await captureScreenshot(page, testInfo, "retry-failed-reply");
  const request = page.waitForRequest("**/rpc/threads/retry");
  await retry.click();
  expect((await request).postDataJSON()).toMatchObject({ json: { runId: failedRunId } });
  await expect(page.getByTestId("composer-error")).toBeHidden();
  // The chat list previews the prompt too, so count only the messages in the thread.
  await expect(page.getByTestId("message-user-bubble").filter({ hasText: prompt })).toHaveCount(1);
});

test("a model server Rakazo cannot reach says so, with what the check found", async ({
  page,
}, testInfo) => {
  await signup(page, `run-unreachable-${Date.now()}@rakazo.test`, "password12", "Run Unreachable");
  await completeOnboarding(page);
  // What the worker records when the user's own server never took the connection.
  const runError = [
    "Request timed out.: Connect Timeout Error (attempted address: 192.168.1.20:8000, timeout: 30000ms) (UND_ERR_CONNECT_TIMEOUT)",
    "Checked again from inside Rakazo: no answer within 8 seconds.",
  ].join("\n");
  await page.route("**/rpc/threads/get", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      json?: { run?: { status: string; error: string | null; retryable?: boolean } };
    };
    const run = body.json?.run;
    if (run?.status === "failed") {
      run.error = runError;
      run.retryable = true;
    }
    await route.fulfill({ response, json: body });
  });
  await page.getByPlaceholder(/^Message /).fill("fail this run");
  await page.getByRole("button", { name: "Send" }).click();
  const error = page.getByTestId("composer-error");
  await expect(error).toContainText(
    "Your model provider couldn't be reached. Check that it's running.",
    { timeout: 30_000 },
  );
  await error.getByRole("button", { name: "Details" }).click();
  await expect(error.locator("pre")).toHaveText(runError);
  await captureScreenshot(page, testInfo, "model-server-unreachable-details");
});
