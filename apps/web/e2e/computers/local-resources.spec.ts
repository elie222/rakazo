import type { Page, Route } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type { LocalComputerResources } from "@rakazo/contracts";
import { DEFAULT_LOCAL_COMPUTER_RESOURCES } from "@rakazo/contracts";
import {
  captureScreenshot,
  chooseOption,
  completeOnboarding,
  createNamedBot,
  openBotSettings,
  openUserSettings,
  signup,
} from "../helpers/helpers";

const HOST_MEMORY_GB = 32;

type LocalResourcesFixture = {
  defaults: LocalComputerResources;
  overrides: Map<string, LocalComputerResources>;
  /** Memory charged for the two inherited computers until they are stopped and started. */
  runningDefaultsMemoryGb: number;
  globalWrites: Array<LocalComputerResources | null>;
  botWrites: Array<{ botId: string; resources: LocalComputerResources | null }>;
  restarts: number;
};

function createFixture(): LocalResourcesFixture {
  return {
    defaults: { ...DEFAULT_LOCAL_COMPUTER_RESOURCES },
    overrides: new Map(),
    runningDefaultsMemoryGb: Math.ceil(DEFAULT_LOCAL_COMPUTER_RESOURCES.memoryGb),
    globalWrites: [],
    botWrites: [],
    restarts: 0,
  };
}

function globalState(fixture: LocalResourcesFixture) {
  const overrides = [...fixture.overrides.values()];
  const inheritedCount = 2 - fixture.overrides.size;
  const overriddenMemoryGb = overrides.reduce(
    (total, resources) => total + Math.ceil(resources.memoryGb),
    0,
  );
  return {
    defaults: { ...fixture.defaults },
    inheritedCount,
    overriddenMemoryGb,
    hostMemoryGb: HOST_MEMORY_GB,
    reservedMemoryGb: inheritedCount * fixture.runningDefaultsMemoryGb + overriddenMemoryGb,
  };
}

function rpcInput<T>(route: Route): T {
  return (route.request().postDataJSON() as { json: T }).json;
}

async function installLocalDesktop(page: Page, fixture: LocalResourcesFixture) {
  await page.route("**/__test/local-resources", async (route) => {
    const input = route.request().postDataJSON() as {
      resources?: LocalComputerResources | null;
    } | null;
    if (input && "resources" in input) {
      const resources = input.resources ? { ...input.resources } : null;
      fixture.globalWrites.push(resources);
      fixture.defaults = resources ? { ...resources } : { ...DEFAULT_LOCAL_COMPUTER_RESOURCES };
    }
    await route.fulfill({ json: { json: globalState(fixture) } });
  });
  await page.route("**/__test/local-runtime/restart", async (route) => {
    fixture.restarts += 1;
    await route.fulfill({ json: { ok: true } });
  });
  await page.route(/\/rpc\/computer\/localResources(\?|$)/, async (route) => {
    const { botId } = rpcInput<{ botId?: string }>(route);
    await route.fulfill({
      json: {
        json: botId
          ? {
              defaults: { ...fixture.defaults },
              override: fixture.overrides.get(botId) ?? null,
            }
          : null,
      },
    });
  });
  await page.route(/\/rpc\/computer\/setLocalResources(\?|$)/, async (route) => {
    const input = rpcInput<{ botId: string; resources: LocalComputerResources | null }>(route);
    const resources = input.resources ? { ...input.resources } : null;
    fixture.botWrites.push({ botId: input.botId, resources });
    if (resources) fixture.overrides.set(input.botId, resources);
    else fixture.overrides.delete(input.botId);
    await route.fulfill({ json: { json: { ok: true } } });
  });
  await page.addInitScript(() => {
    Object.defineProperty(window, "rakazoDesktop", {
      value: {
        platform: "darwin",
        computer: {
          managesHostChoice: true,
          requestAccess: async () => false,
          revokeAccess: async () => {},
          onConfigure: () => () => {},
          localResources: async (input = {}) => {
            const response = await fetch("/__test/local-resources", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(input),
            });
            return (await response.json()).json;
          },
          restartLocalRuntime: async () => {
            await fetch("/__test/local-runtime/restart", { method: "POST" });
          },
        },
        window: {
          close: async () => {},
          minimize: async () => {},
          toggleMaximize: async () => {},
          state: async () => ({ minimized: false, maximized: false, fullScreen: false }),
        },
        oauth: { onCallback: () => () => {} },
        update: {
          state: async () => ({ phase: "idle", currentVersion: "0.1.0" }),
        },
      },
    });
  });
  await page.reload();
}

test("local desktop edits CPU and memory defaults in Settings > Computers", async ({
  page,
}, testInfo) => {
  await signup(
    page,
    `local-resources-global-${Date.now()}@rakazo.test`,
    "password12",
    "Local Resources",
  );
  await completeOnboarding(page);
  const fixture = createFixture();
  await installLocalDesktop(page, fixture);

  const settings = await openUserSettings(page, "computer");
  const group = settings.getByTestId("local-computer-resources");
  const editor = group.getByTestId("local-resources-global");
  const summary = editor.getByTestId("local-resources-summary");
  await expect(editor).toBeVisible();
  await expect(summary).toHaveText(
    "Defaults: 2 GB memory, 2 CPUs, 30s screen timeout, Auto-recovery on",
  );
  await expect(editor.getByTestId("local-resources-reserved")).toHaveText(
    "Reserved: 4 GB of 32 GB memory",
  );
  await expect(editor.getByTestId("local-resources-projected")).toHaveCount(0);
  await editor.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "settings-local-resources");

  await editor.getByRole("button", { name: "Edit local resources" }).click();
  const form = editor.getByTestId("local-resources-form");
  await expect(form).toBeVisible();
  await chooseOption(form.getByRole("combobox", { name: "Memory" }), "8 GB");
  await chooseOption(form.getByRole("combobox", { name: "CPUs" }), "4 CPUs");
  await chooseOption(form.getByRole("combobox", { name: "Screen timeout" }), "60 seconds");
  const recovery = form.getByRole("switch", { name: "Auto-recovery" });
  await expect(recovery).toBeChecked();
  await recovery.click();
  await expect(recovery).not.toBeChecked();
  await expect(editor.getByTestId("local-resources-reserved")).toHaveText(
    "Reserved: 4 GB of 32 GB memory",
  );
  await expect(editor.getByTestId("local-resources-projected")).toHaveText(
    "After restart: 16 GB of 32 GB memory",
  );
  await form.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "settings-local-resources-edit");

  await form.getByRole("button", { name: "Save", exact: true }).click();
  await expect(summary).toHaveText(
    "Defaults: 8 GB memory, 4 CPUs, 60s screen timeout, Auto-recovery off",
  );
  await expect(form).toBeHidden();
  expect(fixture.globalWrites).toEqual([
    { memoryGb: 8, cpus: 4, screenTimeoutSeconds: 60, autoRecovery: false },
  ]);
  await expect(editor.getByTestId("local-resources-reserved")).toHaveText(
    "Reserved: 4 GB of 32 GB memory",
  );
  await expect(editor.getByTestId("local-resources-projected")).toHaveText(
    "After restart: 16 GB of 32 GB memory",
  );
  await expect(
    editor.getByText(/Restart to apply changes\. Stop then start the affected computers\./),
  ).toBeVisible();
  await captureScreenshot(page, testInfo, "settings-local-resources-saved");

  await editor.getByRole("button", { name: "Restart local runtime" }).click();
  await expect.poll(() => fixture.restarts).toBe(1);
  await expect(editor.getByRole("button", { name: "Restart local runtime" })).toBeEnabled();

  // Model the affected computers starting again with their new defaults.
  fixture.runningDefaultsMemoryGb = Math.ceil(fixture.defaults.memoryGb);
  await page.reload();
  const reloaded = await openUserSettings(page, "computer");
  const reloadedEditor = reloaded.getByTestId("local-resources-global");
  await expect(reloadedEditor.getByTestId("local-resources-summary")).toHaveText(
    "Defaults: 8 GB memory, 4 CPUs, 60s screen timeout, Auto-recovery off",
  );
  await expect(reloadedEditor.getByTestId("local-resources-reserved")).toHaveText(
    "Reserved: 16 GB of 32 GB memory",
  );
  await expect(reloadedEditor.getByTestId("local-resources-projected")).toHaveCount(0);
});

test("a dedicated bot overrides and resets its local resources in Own computer settings", async ({
  page,
}, testInfo) => {
  await signup(
    page,
    `local-resources-bot-${Date.now()}@rakazo.test`,
    "password12",
    "Local Resources",
  );
  await completeOnboarding(page);
  const fixture = createFixture();
  await installLocalDesktop(page, fixture);

  const botId = await createNamedBot(page, "Local Builder", { computerMode: "dedicated" });
  await openBotSettings(page);
  const settings = page.getByTestId("bot-settings");
  await expect(settings.getByRole("switch", { name: "Own computer", exact: true })).toBeChecked();
  const editor = settings.getByTestId("local-resources-bot");
  const summary = editor.getByTestId("local-resources-summary");
  await expect(editor).toBeVisible();
  await expect(summary).toHaveText(
    "Using defaults: 2 GB memory, 2 CPUs, 30s screen timeout, Auto-recovery on",
  );
  await editor.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "bot-own-computer-local-resources");

  await editor.getByRole("button", { name: "Edit local resources" }).click();
  const form = editor.getByTestId("local-resources-form");
  await expect(form).toBeVisible();
  await chooseOption(form.getByRole("combobox", { name: "Memory" }), "6 GB");
  await chooseOption(form.getByRole("combobox", { name: "CPUs" }), "4 CPUs");
  await chooseOption(form.getByRole("combobox", { name: "Screen timeout" }), "120 seconds");
  await form.getByRole("switch", { name: "Auto-recovery" }).click();
  await form.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "bot-own-computer-local-resources-edit");

  const override: LocalComputerResources = {
    memoryGb: 6,
    cpus: 4,
    screenTimeoutSeconds: 120,
    autoRecovery: false,
  };
  await form.getByRole("button", { name: "Save", exact: true }).click();
  await expect(summary).toHaveText(
    "Custom: 6 GB memory, 4 CPUs, 120s screen timeout, Auto-recovery off",
  );
  await expect(form).toBeHidden();
  expect(fixture.botWrites).toEqual([{ botId, resources: override }]);
  await expect(
    editor.getByText(/Restart to apply changes\. Stop then start this bot's computer\./),
  ).toBeVisible();
  await captureScreenshot(page, testInfo, "bot-own-computer-local-resources-override");

  await page.reload();
  await openBotSettings(page);
  const reloadedSettings = page.getByTestId("bot-settings");
  const reloadedEditor = reloadedSettings.getByTestId("local-resources-bot");
  await expect(reloadedEditor.getByTestId("local-resources-summary")).toHaveText(
    "Custom: 6 GB memory, 4 CPUs, 120s screen timeout, Auto-recovery off",
  );
  await reloadedEditor.getByRole("button", { name: "Edit local resources" }).click();
  const resetForm = reloadedEditor.getByTestId("local-resources-form");
  await expect(resetForm.getByRole("combobox", { name: "Memory" })).toHaveText("6 GB");
  await expect(resetForm.getByRole("combobox", { name: "CPUs" })).toHaveText("4 CPUs");
  await resetForm.getByRole("button", { name: "Reset to defaults", exact: true }).click();
  await expect(reloadedEditor.getByTestId("local-resources-summary")).toHaveText(
    "Using defaults: 2 GB memory, 2 CPUs, 30s screen timeout, Auto-recovery on",
  );
  await expect(resetForm).toBeHidden();
  expect(fixture.botWrites).toEqual([
    { botId, resources: override },
    { botId, resources: null },
  ]);
  expect(fixture.overrides.has(botId)).toBe(false);
});
