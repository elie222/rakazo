import { expect, test } from "@playwright/test";
import { deferred } from "@rakazo/core/test-async";
import {
  captureScreenshot,
  completeOnboarding,
  makeAdmin,
  refocus,
  signup,
} from "../helpers/helpers";

test.afterEach(async ({ page }) => {
  // A makeAdmin route.fetch can still be in flight when the test finishes.
  await page.unrouteAll({ behavior: "wait" });
});

test("server admins can open the admin tools from one page", async ({ page }, testInfo) => {
  await signup(page, `admin-tools-${Date.now()}@rakazo.test`, "password12", "Demo Admin");
  await completeOnboarding(page);
  await page.route("**/rpc/me", (route) => makeAdmin(route, "me"));
  await page.route("**/rpc/bootstrap", (route) => makeAdmin(route, "bootstrap"));
  await page.route("**/rpc/releaseFreshness", (route) =>
    route.fulfill({ json: { json: { latestRelease: "v0.18.0", daysBehind: 21 } } }),
  );
  let environmentModel: { provider: string; modelId: string } | null = null;
  await page.route(/\/rpc\/models\/deployment\/get(\?|$)/, (route) =>
    route.fulfill({
      json: {
        json: {
          provider: null,
          modelId: null,
          keySaved: false,
          providers: [{ id: "example-provider", name: "Example Provider", models: [] }],
        },
      },
    }),
  );
  await page.route(/\/rpc\/models\/role(\?|$)/, (route) =>
    route.fulfill({
      json: { json: { primary: null, backups: [], deploymentPrimary: environmentModel } },
    }),
  );
  await page.goto("/admin");

  await expect(page.getByText("This server is 21 days behind v0.18.0.")).toBeVisible();
  await expect(page.getByRole("link", { name: "How to upgrade" })).toHaveAttribute(
    "href",
    "https://rakazo.com/docs/self-host-upgrading/",
  );
  const freeAccess = page.getByRole("link", { name: "Free access" });
  const pluginSubmissions = page.getByRole("link", { name: "Plugin submissions" });
  await expect(freeAccess).toHaveAttribute("href", "/admin/access");
  await expect(pluginSubmissions).toHaveAttribute("href", "/admin/plugins");
  await expect(
    page.getByRole("navigation").getByRole("link", { name: "Server defaults" }),
  ).toHaveAttribute("href", "/admin/defaults");
  const noDefaultModel = page.getByRole("status").filter({ hasText: "no default model" });

  for (const theme of ["dark", "light"]) {
    await page.evaluate((theme) => localStorage.setItem("rakazo.uiAppearance", theme), theme);
    await page.reload();
    await expect(page.getByRole("heading", { name: "Admin" })).toBeVisible();
    await expect(page.getByText("This server is 21 days behind v0.18.0.")).toBeVisible();
    await expect(noDefaultModel).toBeVisible();
    await captureScreenshot(page, testInfo, `admin-home-${theme}`);
  }

  await expect(noDefaultModel.getByRole("link", { name: "Server defaults" })).toHaveAttribute(
    "href",
    "/admin/defaults",
  );

  // Another admin's change reaches the open page by signal, or when its tab is focused again.
  const modelChange = deferred<void>();
  let signalling = true;
  await page.route("**/rpc/notifications/subscribe", async (route) => {
    await modelChange.promise;
    // Left open afterwards, so nothing but focus can refresh the page.
    if (!signalling) return;
    await route.fulfill({
      contentType: "text/event-stream",
      body: 'event: message\ndata: {"json":{"type":"deploymentModel"}}\n\n',
    });
  });
  await page.reload();
  await expect(noDefaultModel).toBeVisible();
  // The deployment settings leave out a model from the environment, so only the role read has it.
  environmentModel = { provider: "example-provider", modelId: "example-model" };
  modelChange.resolve();
  await expect(noDefaultModel).toHaveCount(0);
  signalling = false;
  environmentModel = null;
  await refocus(page);
  await expect(noDefaultModel).toBeVisible();
});

test("admins see why the updater cannot update the server", async ({ page }, testInfo) => {
  await signup(page, `admin-updater-${Date.now()}@rakazo.test`, "password12", "Demo Admin");
  await completeOnboarding(page);
  await page.route("**/rpc/me", (route) => makeAdmin(route, "me"));
  await page.route("**/rpc/bootstrap", (route) => makeAdmin(route, "bootstrap"));
  const refusal =
    "Could not read the deployment environment file at /srv/rakazo/.env: EACCES: permission denied, open '/srv/rakazo/.env'";
  await page.route("**/rpc/updater/status", (route) =>
    route.fulfill({
      status: 400,
      json: { json: { defined: false, code: "BAD_REQUEST", status: 400, message: refusal } },
    }),
  );
  await page.goto("/admin");

  const section = page.getByTestId("server-update-section");
  await expect(section.getByText(refusal)).toBeVisible();
  await expect(section.getByRole("button", { name: "Check for updates" })).toHaveCount(0);

  for (const theme of ["dark", "light"]) {
    await page.evaluate((theme) => localStorage.setItem("rakazo.uiAppearance", theme), theme);
    await page.reload();
    await expect(section.getByText(refusal)).toBeVisible();
    await captureScreenshot(page, testInfo, `admin-updater-refusal-${theme}`);
  }
});

test("an admin can retry a failed access check", async ({ page }) => {
  await signup(page, `admin-retry-${Date.now()}@rakazo.test`, "password12", "Demo Admin");
  await completeOnboarding(page);
  let online = false;
  await page.route("**/rpc/me", (route) => (online ? makeAdmin(route, "me") : route.abort()));
  await page.goto("/admin");
  const retry = page.getByRole("alert").getByRole("button", { name: "Retry" });
  await expect(retry).toBeEnabled();
  await expect(page).toHaveURL(/\/admin$/);
  online = true;
  await retry.click();
  await expect(page.getByRole("link", { name: "Free access" })).toBeVisible();
});

test("an admin can retry a failed access check on server defaults", async ({ page }) => {
  await signup(page, `admin-defaults-retry-${Date.now()}@rakazo.test`, "password12", "Demo Admin");
  await completeOnboarding(page);
  let online = false;
  await page.route("**/rpc/me", (route) => (online ? makeAdmin(route, "me") : route.abort()));
  await page.goto("/admin/defaults");
  const retry = page.getByRole("alert").getByRole("button", { name: "Retry" });
  await expect(retry).toBeEnabled();
  await expect(page).toHaveURL(/\/admin\/defaults$/);
  online = true;
  await retry.click();
  await expect(retry).toHaveCount(0);
  await expect(page).toHaveURL(/\/admin\/defaults$/);
});

test("an admin can trigger a server update when the updater sidecar is enabled", async ({
  page,
}, testInfo) => {
  await signup(page, `admin-update-${Date.now()}@rakazo.test`, "password12", "Demo Admin");
  await completeOnboarding(page);
  await page.route("**/rpc/me", (route) => makeAdmin(route, "me"));
  await page.route("**/rpc/bootstrap", (route) => makeAdmin(route, "bootstrap"));
  await page.route("**/rpc/releaseFreshness", (route) => route.fulfill({ json: { json: null } }));

  let scheduledFailure = false;
  let phase: "idle" | "running" | "done" = "idle";
  await page.route("**/rpc/updater/status", (route) => {
    const body =
      phase === "idle"
        ? {
            available: true,
            running: false,
            currentTag: "sha-1111111111111111111111111111111111111111",
            previousTag: "v0.18.0",
            revision: "1111111111111111111111111111111111111111",
            lastRun: null,
          }
        : phase === "running"
          ? {
              available: true,
              running: true,
              currentTag: "sha-1111111111111111111111111111111111111111",
              previousTag: "v0.18.0",
              revision: "1111111111111111111111111111111111111111",
              lastRun: null,
            }
          : {
              available: true,
              running: false,
              currentTag: "sha-2222222222222222222222222222222222222222",
              previousTag: "sha-1111111111111111111111111111111111111111",
              revision: "2222222222222222222222222222222222222222",
              lastRun: {
                startedAt: "2026-12-10T20:00:00.000Z",
                finishedAt: scheduledFailure
                  ? "2026-12-10T20:02:00.000Z"
                  : "2026-12-10T20:01:00.000Z",
                ok: !scheduledFailure,
                fromCommit: "1111111111111111111111111111111111111111",
                toCommit: "2222222222222222222222222222222222222222",
                fromTag: "sha-1111111111111111111111111111111111111111",
                toTag: "sha-2222222222222222222222222222222222222222",
                strategy: "pull",
                repoUrl: "https://github.com/elie222/rakazo",
                branch: "main",
                restart: "recreated",
                restartAdvice: scheduledFailure ? "" : "Updated.",
                error: scheduledFailure ? "Could not check the next release." : null,
                steps: [],
              },
            };
    return route.fulfill({ json: { json: body } });
  });
  await page.route("**/rpc/updater/check", (route) =>
    route.fulfill({
      json: {
        json:
          phase === "done"
            ? {
                upToDate: true,
                currentTag: "sha-2222222222222222222222222222222222222222",
                targetTag: "sha-2222222222222222222222222222222222222222",
                targetCommit: "2222222222222222222222222222222222222222",
                reason: "Up to date.",
              }
            : {
                upToDate: false,
                currentTag: "sha-1111111111111111111111111111111111111111",
                targetTag: "sha-2222222222222222222222222222222222222222",
                targetCommit: "2222222222222222222222222222222222222222",
                reason: "Latest main build: 2222222.",
              },
      },
    }),
  );
  await page.route("**/rpc/updater/apply", (route) => {
    phase = "running";
    return route.fulfill({ json: { json: { started: true } } });
  });

  await page.goto("/admin");
  const section = page.getByTestId("server-update-section");
  await expect(section.getByText("Update available")).toBeVisible();
  const updateButton = section.getByRole("button", { name: "Update server" });
  await expect(updateButton).toBeEnabled();

  // Another admin updates the server while this tab is in the background.
  phase = "done";
  await refocus(page);
  await expect(section.getByText("Up to date")).toBeVisible();
  await expect(updateButton).toBeHidden();
  phase = "idle";
  await refocus(page);
  await expect(updateButton).toBeEnabled();

  for (const theme of ["dark", "light"]) {
    await page.evaluate((theme) => localStorage.setItem("rakazo.uiAppearance", theme), theme);
    await page.reload();
    await expect(section.getByRole("button", { name: "Update server" })).toBeVisible();
    await captureScreenshot(page, testInfo, `admin-server-update-${theme}`);
  }

  await section.getByRole("button", { name: "Update server" }).click();
  await expect(section.getByText("Updating server…")).toBeVisible();
  phase = "done";
  await expect(section.getByText("Server updated. Reload to use the new version.")).toBeVisible({
    timeout: 10_000,
  });
  const reload = section.getByRole("button", { name: "Reload" });
  await expect(reload).toBeVisible();

  scheduledFailure = true;
  await refocus(page);
  await expect(section.getByText("Could not check the next release.")).toBeVisible();
  await expect(reload).toBeVisible();
});
