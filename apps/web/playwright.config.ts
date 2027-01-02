import { existsSync } from "node:fs";
import path from "node:path";
import { defineConfig, devices } from "@playwright/test";
import { isRealSandboxProvider } from "./e2e/helpers/helpers";

const webPort = Number(process.env.WEB_PORT ?? 5173);
const baseURL = process.env.PLAYWRIGHT_BASE_URL ?? `http://127.0.0.1:${webPort}`;
const realSandbox = isRealSandboxProvider();
const boatSandbox = process.env.SANDBOX_PROVIDER === "boat";
// Pull-request CI runs a focused smoke suite of core user journeys to keep PR feedback around
// two minutes; all remaining feature, visual, and edge-case specs (plus any test tagged @nightly)
// run every night in nightly-verification.yml.
const skipNightly = Boolean(process.env.E2E_SKIP_NIGHTLY);
// Nightly pulls these long specs into their own jobs so they do not share a shard and set the floor.
const skipHeavy = process.env.E2E_SKIP_HEAVY === "1";
const heavySpecs = ["page-browser", "pages"];
export const PR_SMOKE_SPECS = [
  "golden.spec.ts",
  "account/account-deletion.spec.ts",
  "account/desktop-checkout.spec.ts",
  "account/first-account-setup.spec.ts",
  "account/model-oauth-emulator.spec.ts",
  "account/onboarding-model-required.spec.ts",
  "account/ui-appearance.spec.ts",
  "approvals/consequential-approval.spec.ts",
  "bots/bot-crud.spec.ts",
  "bots/routine-execution.spec.ts",
  "calls/call-controls.spec.ts",
  "chat/artifact-preview.spec.ts",
  "chat/composer-overlap.spec.ts",
  "chat/composer-slash.spec.ts",
  "chat/group-chats.spec.ts",
  "chat/mixed-arabic.spec.ts",
  "chat/peer-messages.spec.ts",
  "chat/stop-by-message.spec.ts",
  "chat/time-separators-replies.spec.ts",
  "chat/unusable-answer-retry.spec.ts",
  "computers/computer-boot-leave.spec.ts",
  "pages/page-web-app.spec.ts",
  "settings/add-provider-labels.spec.ts",
  "settings/integration-setup.spec.ts",
  "settings/trusted-link-sites-settings.spec.ts",
  "shell/point-ask.spec.ts",
  "shell/space-switch.spec.ts",
  "spaces/spaces.spec.ts",
];
// GitHub Actions shards the suite; each shard writes a blob that the merge job turns into one report.
const blobOptions = process.env.E2E_SHARD_NAME
  ? { outputDir: "../../blob-report", fileName: `report-${process.env.E2E_SHARD_NAME}.zip` }
  : { outputDir: "../../blob-report" };
const reporters = [
  ...(process.env.CI ? ([["github"]] as const) : []),
  ["list"] as const,
  process.env.GITHUB_ACTIONS
    ? (["blob", blobOptions] as const)
    : (["html", { open: "never", outputFolder: "../../playwright-report" }] as const),
];

const ignoredSpecs = skipHeavy ? heavySpecs.map((name) => `**/${name}.spec.ts`) : [];

if (skipNightly) {
  const missing = PR_SMOKE_SPECS.filter(
    (spec) => !existsSync(path.join(import.meta.dirname, "e2e", spec)),
  );
  if (missing.length) {
    throw new Error(`Missing PR_SMOKE_SPECS entries in apps/web/e2e: ${missing.join(", ")}`);
  }
}

export default defineConfig({
  testDir: "./e2e",
  testMatch: skipNightly ? PR_SMOKE_SPECS : undefined,
  testIgnore: ignoredSpecs.length ? ignoredSpecs : undefined,
  grepInvert: skipNightly ? /@nightly/ : undefined,
  forbidOnly: Boolean(process.env.CI),
  // Specs that must stay ordered opt into test.describe.configure({ mode: "serial" }).
  // CI defaults to two workers per shard (nightly runs against vite dev); PR preview shards pass
  // E2E_WORKERS=3 because serving a built bundle leaves headroom on GitHub's 4-vCPU runners,
  // whereas four concurrent Chromiums still starve. Heavy page-browser runs alone with one worker
  // so its second Chromium is not fighting a peer.
  fullyParallel: !realSandbox,
  workers: realSandbox
    ? 1
    : process.env.E2E_WORKERS
      ? Number(process.env.E2E_WORKERS)
      : process.env.CI
        ? 2
        : undefined,
  timeout: boatSandbox ? 600_000 : realSandbox ? 300_000 : 120_000,
  expect: { timeout: boatSandbox ? 300_000 : realSandbox ? 90_000 : 20_000 },
  reporter: reporters,
  use: {
    baseURL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    // Video encodes every test on CI; screenshots and the failure trace are enough to debug.
    video: process.env.CI ? "off" : "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command:
      process.env.E2E_PREVIEW === "1"
        ? "./node_modules/.bin/vite preview --strictPort"
        : "pnpm dev",
    url: baseURL,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
