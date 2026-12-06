import type { Route } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, openBotPanel, signup } from "../helpers/helpers";

const GIB = 1024 ** 3;

test("a running computer shows its CPU and memory use", async ({ page }, testInfo) => {
  await signup(page, `computer-load-${Date.now()}@rakazo.test`, "password12", "Computer Load");
  await completeOnboarding(page);
  // The fixture computer cannot be measured, so the reads it answers carry a reading.
  const withLoad = async (route: Route, computerOf: (json: Record<string, unknown>) => unknown) => {
    try {
      const response = await route.fetch();
      const body = (await response.json()) as { json?: Record<string, unknown> };
      const computer = body.json && (computerOf(body.json) as Record<string, unknown> | undefined);
      if (computer) {
        computer.state = "running";
        computer.loadAvailable = true;
      }
      await route.fulfill({ response, json: body });
    } catch (error) {
      if (!String(error).includes("Route is already handled")) throw error;
    }
  };
  await page.route("**/rpc/computer/status", (route) => withLoad(route, (json) => json));
  await page.route("**/rpc/threads/get", (route) => withLoad(route, (json) => json.computer));
  await page.route("**/rpc/computer/load", (route) =>
    route.fulfill({
      json: { json: { cpuPercent: 23, memUsedBytes: 3.1 * GIB, memTotalBytes: 8 * GIB } },
    }),
  );
  await page.evaluate(() => localStorage.setItem("rakazo.showComputerLoad", "on"));
  await page.reload();
  await openBotPanel(page);
  const load = page.getByTestId("computer-load");
  await expect(load.getByRole("progressbar", { name: "CPU" })).toHaveAttribute(
    "aria-valuenow",
    "23",
  );
  await expect(load).toContainText("3.1 of 8 GB");
  await expect(page.getByTestId("computer-load-caption").first()).toHaveText(
    "CPU 23%RAM 3.1 of 8 GB",
  );
  await captureScreenshot(page, testInfo, "computer-load");
  await page.unrouteAll({ behavior: "ignoreErrors" });
});
