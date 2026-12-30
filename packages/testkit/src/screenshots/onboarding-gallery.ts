import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { createWriteStream, existsSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { serve } from "@hono/node-server";
import {
  BillingEmulator,
  ComposioConnector,
  EmailEmulator,
  FakeComposioClient,
  listPiCatalog,
  MessagingTeamChatEmulator,
  ThirdPartyConnectorEmulator,
} from "@rakazo/adapters";
import { EXPERIMENTS } from "@rakazo/contracts";
import { errorMessage as formatErrorMessage } from "@rakazo/core";
import { createDb } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { TEST_BILLING_CONFIGURATION } from "../billing-configuration.js";
import { disposableDatabaseEnv } from "../cli/postgres.js";
import { runProcess } from "../cli/process.js";
import { createModelConnectionFixtureFetch } from "../model-connection-fixture.js";
import { PluginMarketplaceFixture } from "../plugin-marketplace-fixture.js";
import { ensurePlan } from "./ios-screenshot-seed.js";
import type { OnboardingGallerySection } from "./render-onboarding-gallery.js";
import { renderOnboardingGallery } from "./render-onboarding-gallery.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const CATALOG_DIR = path.join(ROOT, "apps", "mobile", "e2e", "ios-screenshots");
const APP_ID = "com.rakazo.app";
const API_PORT = 3112;
const WEB_PORT = 5182;
const DEFAULT_METRO_PORT = 8081;
const DATABASE = "rakazo_onboarding_gallery";
const PASSWORD = "onboarding-capture-password-1234";

type Surface = "mobile" | "web";

const running = new Set<() => void>();
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    for (const stop of running) stop();
    process.exit(130);
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const serverUrl =
    process.env.DATABASE_URL?.trim() || "postgres://rakazo:rakazo@127.0.0.1:54318/postgres";
  const outDir = path.resolve(args.out || path.join(ROOT, "test-report", "onboarding-gallery"));
  await mkdir(outDir, { recursive: true });
  const existingManifestPath = path.join(outDir, "manifest.json");
  const priorSections: OnboardingGallerySection[] = await readFile(existingManifestPath, "utf8")
    .then((raw) => JSON.parse(raw) as OnboardingGallerySection[])
    .catch(() => []);

  process.env.BETTER_AUTH_SECRET = "onboarding-gallery-auth-secret-32";
  process.env.ENCRYPTION_KEY = "onboarding-gallery-enc-key-32-chr";
  process.env.SCREEN_PROXY_SECRET = "onboarding-gallery-screen-sec-32";

  const backend = await startOnboardingBackend({
    root: ROOT,
    serverUrl,
    port: API_PORT,
    webOrigin: `http://127.0.0.1:${WEB_PORT}`,
    dataDir: path.join(ROOT, ".tmp", "onboarding-gallery-data"),
  });

  const sections: OnboardingGallerySection[] = [];
  try {
    if (args.surfaces.includes("web")) {
      const webServer = await startWebServer(backend.apiUrl, outDir);
      try {
        for (const walkthroughVariant of EXPERIMENTS["onboarding-walkthrough"]) {
          sections.push(
            await captureWebWalkthroughVariant({
              walkthroughVariant,
              apiUrl: backend.apiUrl,
              webUrl: `http://127.0.0.1:${WEB_PORT}`,
              databaseUrl: backend.databaseUrl,
              completeCheckout: backend.completeCheckout,
              outDir,
            }),
          );
        }
      } finally {
        webServer.stop();
      }
    }

    if (args.surfaces.includes("mobile")) {
      const udid = await simulatorUdid();
      const metroPort = await freeMetroPort();
      const metro = await startMetro(backend.apiUrl, outDir, metroPort);
      const restoreSync = () => {
        try {
          execFileSync("xcrun", [
            "simctl",
            "spawn",
            udid,
            "defaults",
            "delete",
            APP_ID,
            "RCT_jsLocation",
          ]);
        } catch {
          // Already absent.
        }
      };
      running.add(restoreSync);
      try {
        await pointAppAtMetro(udid, metroPort);
        sections.push(
          await captureIosOnboarding({
            udid,
            apiUrl: backend.apiUrl,
            databaseUrl: backend.databaseUrl,
            completeCheckout: backend.completeCheckout,
            outDir,
          }),
        );
      } finally {
        running.delete(restoreSync);
        metro.stop();
        await restoreAppMetro(udid);
      }
    }
  } finally {
    await backend.stop();
  }

  const replacedIds = new Set(sections.map((s) => s.id));
  const mergedSections = [...priorSections.filter((s) => !replacedIds.has(s.id)), ...sections];
  const indexPath = path.join(outDir, "index.html");
  await writeFile(indexPath, renderOnboardingGallery(mergedSections));
  await writeFile(existingManifestPath, `${JSON.stringify(mergedSections, null, 2)}\n`);

  for (const section of sections) {
    console.log(
      `${section.id}\t${section.error ? "partial" : "ok"}\t${section.shots.length} shots${section.video ? `\tvideo=${section.video}` : ""}`,
    );
    if (section.error) console.log(`  ${section.error.replaceAll("\n", "\n  ")}`);
  }
  console.log(`Gallery: ${indexPath}`);
  if (sections.some((section) => section.error)) process.exitCode = 1;
}

/**
 * Isolated production-like API: billing enabled, `AGENT_RUNTIME=pi` so `needsModel` is true
 * until the user connects a model, and `EXPERIMENTS=onboarding-walkthrough` enabled.
 */
async function startOnboardingBackend(input: {
  root: string;
  serverUrl: string;
  port: number;
  webOrigin: string;
  dataDir: string;
}) {
  const databaseUrl = await recreateDatabase(input.serverUrl);
  await rm(input.dataDir, { recursive: true, force: true });
  const apiUrl = `http://127.0.0.1:${input.port}`;
  Object.assign(process.env, {
    NODE_ENV: "test",
    ...disposableDatabaseEnv(databaseUrl),
    WAKEUP_DRIVER: "memory",
    SANDBOX_PROVIDER: "fake",
    AGENT_RUNTIME: "pi",
    CLOUD_AGENT_PROVIDER: "emulator",
    RAKAZO_LIVE_MODEL_CATALOG: "off",
    COMPOSIO_API_KEY: "",
    POSTHOG_API_KEY: "",
    POSTHOG_HOST: "",
    SENTRY_DSN: "",
    INTEGRATIONS_CATALOG_URL: "",
    BETTER_AUTH_URL: apiUrl,
    WEB_ORIGIN: input.webOrigin,
    API_HOST: "127.0.0.1",
    API_PORT: String(input.port),
    API_URL: apiUrl,
    DATA_DIR: input.dataDir,
    SIGNUPS_ENABLED: "true",
    SIGNUP_ALLOWLIST: "",
    EXPERIMENTS: "onboarding-walkthrough",
    PAYMENT_WALLET_PROVIDER: "emulator",
    // The emulator bills, so it needs plans to sell.
    BILLING_CONFIGURATION: JSON.stringify(TEST_BILLING_CONFIGURATION),
    LOG_LEVEL: "warn",
    CI: "1",
  });

  execFileSync("pnpm", ["db:migrate"], { cwd: input.root, env: process.env, stdio: "inherit" });

  const { createApp } = await import("@rakazo/api/app");
  const thirdParties = new ThirdPartyConnectorEmulator();
  const marketplace = new PluginMarketplaceFixture(thirdParties.fetch);
  const billing = new BillingEmulator({ modelCredits: true });
  const handles = await createApp({
    databaseUrl,
    dataDir: input.dataDir,
    apiHost: "127.0.0.1",
    apiUrl,
    composio: new ComposioConnector({ client: new FakeComposioClient() }),
    email: new EmailEmulator(),
    billing,
    messaging: new MessagingTeamChatEmulator({ provider: "slack" }),
    modelConnectionFetch: createModelConnectionFixtureFetch(listPiCatalog()),
    remoteConnectors: { fetch: marketplace.fetch, resolveHostname: thirdParties.resolveHostname },
    pluginRepoFetcher: marketplace.repo,
    pluginMarketplaceRead: marketplace.index,
    integrationsCatalogUrl: "https://catalog.example.test/",
  });
  const server = serve({
    fetch: handles.app.fetch,
    hostname: "127.0.0.1",
    port: input.port,
  }) as Server;
  await waitForHealth(`${apiUrl}/health`);
  return {
    apiUrl,
    databaseUrl,
    completeCheckout: (customerId: string) => {
      billing.completeByokCheckout(customerId);
    },
    async stop() {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      await handles.stop().catch(() => undefined);
    },
  };
}

async function captureWebWalkthroughVariant(input: {
  walkthroughVariant: "classic" | "walkthrough";
  apiUrl: string;
  webUrl: string;
  databaseUrl: string;
  completeCheckout: (customerId: string) => void;
  outDir: string;
}): Promise<OnboardingGallerySection> {
  const id = `web-${input.walkthroughVariant}`;
  const title =
    input.walkthroughVariant === "classic"
      ? "Web — classic (control)"
      : "Web — walkthrough (treatment)";
  const sectionDir = path.join(input.outDir, id);
  const rawVideoDir = path.join(input.outDir, ".videos", id);
  await rm(sectionDir, { recursive: true, force: true });
  await mkdir(sectionDir, { recursive: true });
  await mkdir(rawVideoDir, { recursive: true });

  const user = await createUserInExperimentBuckets(
    input.apiUrl,
    input.databaseUrl,
    { "onboarding-walkthrough": input.walkthroughVariant },
    "web",
  );

  const webRequire = createRequire(path.join(ROOT, "apps", "web", "package.json"));
  const { chromium } = webRequire("@playwright/test") as typeof import("@playwright/test");
  const browser = await chromium.launch({ headless: true });
  const shots: { name: string; src: string }[] = [];
  let errorMessage: string | undefined;

  const snap = async (page: import("@playwright/test").Page, name: string) => {
    await page.waitForTimeout(350);
    const filename = `${name}.png`;
    await page.screenshot({ path: path.join(sectionDir, filename) });
    shots.push({ name: filename, src: `${id}/${filename}` });
  };

  let videoPath: string | undefined;
  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      recordVideo: { dir: rawVideoDir, size: { width: 1280, height: 800 } },
    });
    const page = await context.newPage();
    try {
      await page.goto(`${input.webUrl}/sign-up`, { waitUntil: "networkidle" });
      await snap(page, "01-sign-up");

      await page.goto(`${input.webUrl}/sign-in`, { waitUntil: "networkidle" });
      const emailToggle = page.getByRole("button", { name: /Sign in with email/i });
      if (await emailToggle.isVisible().catch(() => false)) await emailToggle.click();
      await page.getByLabel("Email", { exact: true }).fill(user.email);
      await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
      await page.getByRole("button", { name: /^Sign in$/i }).click();

      await page.getByTestId("billing-paywall").waitFor({ timeout: 20_000 });
      await snap(page, "02-paywall");

      await completeUserPlan(input.apiUrl, input.databaseUrl, user, input.completeCheckout);
      await page.goto(`${input.webUrl}/app`, { waitUntil: "networkidle" });

      if (input.walkthroughVariant === "walkthrough") {
        await page.getByRole("heading", { name: "Meet your AI team" }).waitFor({ timeout: 20_000 });
        await snap(page, "03-intro-team");
        await page.getByRole("button", { name: "Next", exact: true }).click();

        await page
          .getByRole("heading", { name: "Set routines, stay in flow" })
          .waitFor({ timeout: 10_000 });
        await snap(page, "04-intro-routines");
        await page.getByRole("button", { name: "Next", exact: true }).click();

        await page
          .getByRole("heading", { name: "Use your own AI or ours" })
          .waitFor({ timeout: 10_000 });
        await snap(page, "05-intro-models");
        await page.getByRole("button", { name: "Get started", exact: true }).click();

        await page
          .getByRole("heading", { name: "How will you use Rakazo?" })
          .waitFor({ timeout: 10_000 });
        await snap(page, "06-survey-use");
        await page.getByRole("button", { name: "Work", exact: true }).click();

        await page
          .getByRole("heading", { name: "How big is your team?" })
          .waitFor({ timeout: 10_000 });
        await snap(page, "07-survey-team-size");
        await page.getByRole("button", { name: "2–10", exact: true }).click();

        await page
          .getByRole("heading", { name: "How did you hear about us?" })
          .waitFor({ timeout: 10_000 });
        await snap(page, "08-survey-source");
        await page.getByRole("button", { name: "Continue", exact: true }).click();

        await page
          .getByLabel("What do you most want Rakazo to help with?")
          .waitFor({ timeout: 10_000 });
        await snap(page, "09-survey-reason");
        await page.getByRole("button", { name: "Continue", exact: true }).click();
      } else {
        await page
          .getByRole("heading", { name: /Welcome to Rakazo/i })
          .waitFor({ timeout: 20_000 });
        await snap(page, "03-classic-survey");
        await page.getByRole("button", { name: "Continue", exact: true }).click();
      }

      await page.getByRole("heading", { name: /Connect a model/i }).waitFor({ timeout: 20_000 });
      await snap(page, "10-connect-model");
    } catch (error) {
      errorMessage = formatErrorMessage(error);
      await snap(page, "99-failure-state").catch(() => undefined);
    } finally {
      const video = page.video();
      await context.close();
      if (video) {
        const raw = await video.path();
        videoPath = await finalizeVideo(raw, path.join(sectionDir, "flow.mp4"), id);
      }
    }
  } finally {
    await browser.close();
  }

  return {
    id,
    title,
    subtitle: `Experiment onboarding-walkthrough=${input.walkthroughVariant} (billing enabled, needsModel=true)`,
    video: videoPath,
    shots,
    error: errorMessage,
  };
}

async function captureIosOnboarding(input: {
  udid: string;
  apiUrl: string;
  databaseUrl: string;
  completeCheckout: (customerId: string) => void;
  outDir: string;
}): Promise<OnboardingGallerySection> {
  const id = "ios-mobile";
  const sectionDir = path.join(input.outDir, id);
  const workPre = path.join(input.outDir, ".maestro", "onboarding-pre");
  const workPost = path.join(input.outDir, ".maestro", "onboarding-post");
  await rm(sectionDir, { recursive: true, force: true });
  await rm(workPre, { recursive: true, force: true });
  await rm(workPost, { recursive: true, force: true });
  await mkdir(sectionDir, { recursive: true });
  await mkdir(workPre, { recursive: true });
  await mkdir(workPost, { recursive: true });

  const mobileUser = await createUserInExperimentBuckets(
    input.apiUrl,
    input.databaseUrl,
    { "onboarding-walkthrough": "walkthrough" },
    "mobile",
  );
  const email = mobileUser.email;
  const videoFile = path.join(sectionDir, "flow.mp4");
  const recorder = startSimulatorRecording(input.udid, videoFile);

  let errorMessage: string | undefined;
  try {
    await runProcess(
      "maestro",
      [
        "--udid",
        input.udid,
        "test",
        "--no-ansi",
        "--flatten-debug-output",
        "--debug-output",
        path.join(workPre, "debug"),
        "--test-output-dir",
        path.join(workPre, "out"),
        "-e",
        `RAKAZO_ONBOARDING_EMAIL=${email}`,
        "-e",
        `RAKAZO_ONBOARDING_PASSWORD=${PASSWORD}`,
        path.join(CATALOG_DIR, "flows", "onboarding-pre-checkout.yaml"),
      ],
      process.env,
    );

    // Complete checkout for the brand-new mobile account so Phase 2 shows post-payment onboarding.
    await completeUserPlan(input.apiUrl, input.databaseUrl, mobileUser, input.completeCheckout);

    await runProcess(
      "maestro",
      [
        "--udid",
        input.udid,
        "test",
        "--no-ansi",
        "--flatten-debug-output",
        "--debug-output",
        path.join(workPost, "debug"),
        "--test-output-dir",
        path.join(workPost, "out"),
        path.join(CATALOG_DIR, "flows", "onboarding-post-checkout.yaml"),
      ],
      process.env,
    );
  } catch (error) {
    errorMessage = formatErrorMessage(error);
  } finally {
    await recorder.stop();
  }

  const shots = await collectMaestroShots([workPre, workPost], sectionDir, id);
  return {
    id,
    title: "iOS Mobile — full onboarding",
    subtitle: "Fresh signup (billing enabled, needsModel=true, real model catalog)",
    video: existsSync(videoFile) ? `${id}/flow.mp4` : undefined,
    shots,
    error: errorMessage,
  };
}

function startSimulatorRecording(udid: string, outputPath: string) {
  const child = spawn(
    "xcrun",
    ["simctl", "io", udid, "recordVideo", "--codec=h264", "--force", outputPath],
    {
      stdio: "ignore",
    },
  );
  return {
    async stop() {
      if (child.exitCode !== null) return;
      child.kill("SIGINT");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolve();
        }, 10_000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
  };
}

async function finalizeVideo(rawWebm: string, mp4Target: string, sectionId: string) {
  try {
    await promisify(execFile)("ffmpeg", [
      "-y",
      "-i",
      rawWebm,
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      mp4Target,
    ]);
    return `${sectionId}/flow.mp4`;
  } catch {
    const webmTarget = mp4Target.replace(/\.mp4$/, ".webm");
    await copyFile(rawWebm, webmTarget);
    return `${sectionId}/flow.webm`;
  }
}

async function createUserInExperimentBuckets(
  apiUrl: string,
  databaseUrl: string,
  desired: Partial<{ [K in keyof typeof EXPERIMENTS]: (typeof EXPERIMENTS)[K][number] }>,
  surface: "web" | "mobile",
) {
  const db = createDb(databaseUrl, { applicationName: "onboarding-gallery" });
  try {
    for (let attempt = 1; attempt <= 60; attempt += 1) {
      const email = `onboarding-${surface}-${attempt}-${Date.now()}@example.test`;
      const response = await fetch(`${apiUrl}/api/auth/sign-up/email`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: `http://127.0.0.1:${WEB_PORT}`,
        },
        body: JSON.stringify({ email, password: PASSWORD, name: "Alex" }),
      });
      if (!response.ok)
        throw new Error(`sign-up failed: ${response.status} ${await response.text()}`);
      const cookies = response.headers
        .getSetCookie()
        .map((c) => c.split(";")[0])
        .join("; ");
      const headers = { cookie: cookies };
      const me = await rpc<{ userId: string }>(apiUrl, headers, "me");
      const matches = (Object.entries(desired) as [keyof typeof EXPERIMENTS, string][]).every(
        ([key, variant]) => {
          const variants = EXPERIMENTS[key];
          const bucket =
            createHash("sha256").update(`${key}:${me.userId}`).digest()[0]! % variants.length;
          return variants[bucket] === variant;
        },
      );
      if (matches) {
        await db.prisma.user.update({
          where: { id: me.userId },
          data: { signupSurface: surface, emailVerified: true },
        });
        return { email, userId: me.userId, headers };
      }
    }
    throw new Error(`Could not find user matching buckets ${JSON.stringify(desired)}`);
  } finally {
    await db.prisma.$disconnect();
    await db.pool.end();
  }
}

async function completeUserPlan(
  apiUrl: string,
  databaseUrl: string,
  user: { userId: string; headers: Record<string, string> },
  completeCheckout: (customerId: string) => void,
) {
  const db = createDb(databaseUrl, { applicationName: "onboarding-gallery-plan" });
  try {
    await ensurePlan({
      apiUrl,
      headers: user.headers,
      prisma: db.prisma,
      complete: completeCheckout,
      userId: user.userId,
      trial: true,
    });
  } finally {
    await db.prisma.$disconnect();
    await db.pool.end();
  }
}

async function rpc<T>(
  apiUrl: string,
  headers: Record<string, string>,
  proc: string,
  input?: unknown,
) {
  const response = await fetch(`${apiUrl}/rpc/${proc}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ json: input ?? {} }),
  });
  if (!response.ok)
    throw new Error(`rpc ${proc} failed: ${response.status} ${await response.text()}`);
  const payload = (await response.json()) as { json: T };
  return payload.json;
}

async function collectMaestroShots(workDirs: string[], dest: string, sectionId: string) {
  const found = new Map<string, string>();
  for (const work of workDirs) {
    await walk(work, async (file) => {
      const name = path.basename(file);
      if (!/^\d{2}-[a-z0-9-]+\.png$/i.test(name)) return;
      found.set(name, file);
    });
  }
  const names = [...found.keys()].sort((a, b) => a.localeCompare(b));
  for (const name of names) {
    const source = found.get(name);
    if (source) await copyFile(source, path.join(dest, name));
  }
  return names.map((name) => ({ name, src: `${sectionId}/${name}` }));
}

async function walk(dir: string, visit: (file: string) => Promise<void>) {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(full, visit);
    else if (entry.isFile()) await visit(full);
  }
}

async function recreateDatabase(serverUrl: string) {
  const admin = new URL(serverUrl);
  if (!["127.0.0.1", "localhost", "::1"].includes(admin.hostname)) {
    throw new Error(
      `Refusing to recreate ${DATABASE} on non-local host "${admin.hostname}"; point DATABASE_URL at a local Postgres server.`,
    );
  }
  admin.pathname = "/postgres";
  const db = createDb(admin.toString(), { applicationName: "onboarding-gallery" });
  try {
    await db.pool.query(`drop database if exists ${DATABASE} with (force)`);
    await db.pool.query(`create database ${DATABASE}`);
  } finally {
    await db.prisma.$disconnect();
    await db.pool.end();
  }
  const target = new URL(serverUrl);
  target.pathname = `/${DATABASE}`;
  return target.toString();
}

async function waitForHealth(url: string, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (
      await fetch(url).then(
        (r) => r.ok,
        () => false,
      )
    )
      return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`API did not answer ${url}`);
}

function startWebServer(apiUrl: string, outDir: string) {
  return startServer({
    name: "Web dev server",
    args: ["--filter", "@rakazo/web", "exec", "vite"],
    port: WEB_PORT,
    log: path.join(outDir, "web.log"),
    env: {
      API_PROXY_TARGET: apiUrl,
      WEB_PORT: String(WEB_PORT),
      RAKAZO_DEV_HOST: "127.0.0.1",
      SCREEN_PROXY_SECRET: process.env.SCREEN_PROXY_SECRET ?? "",
      BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET ?? "",
    },
    ready: () =>
      fetch(`http://127.0.0.1:${WEB_PORT}/`).then(
        (r) => r.ok,
        () => false,
      ),
  });
}

function startMetro(apiUrl: string, outDir: string, port: number) {
  return startServer({
    name: "Metro",
    args: [
      "--filter",
      "@rakazo/mobile",
      "exec",
      "expo",
      "start",
      "--dev-client",
      "--port",
      String(port),
      "--localhost",
    ],
    port,
    log: path.join(outDir, "metro.log"),
    env: {
      EXPO_PUBLIC_API_URL: apiUrl,
      EXPO_PUBLIC_HIDE_LOGBOX: "1",
      EXPO_NO_TELEMETRY: "1",
      CI: "1",
    },
    ready: () =>
      fetch(`http://localhost:${port}/status`).then(
        async (r) => (await r.text()).includes("packager-status:running"),
        () => false,
      ),
  });
}

async function freeMetroPort() {
  for (let port = DEFAULT_METRO_PORT; port < DEFAULT_METRO_PORT + 20; port += 1) {
    const answered = await fetch(`http://localhost:${port}/status`).then(
      () => true,
      () => false,
    );
    if (!answered && (await canListen(port))) return port;
  }
  throw new Error(`No free port for Metro from ${DEFAULT_METRO_PORT}`);
}

function canListen(port: number) {
  return new Promise<boolean>((resolve) => {
    const server = createServer()
      .once("error", () => resolve(false))
      .listen(port, "localhost", () => server.close(() => resolve(true)));
  });
}

async function simulatorUdid() {
  const output = await promisify(execFile)("xcrun", ["simctl", "list", "devices", "booted", "-j"]);
  const booted = Object.values(
    (JSON.parse(output.stdout) as { devices: Record<string, { udid: string; name: string }[]> })
      .devices,
  ).flat();
  const requested = process.env.SIM_UDID?.trim();
  if (requested) return requested;
  if (booted.length === 1 && booted[0]) return booted[0].udid;
  throw new Error(
    booted.length === 0
      ? "Boot an iPhone simulator with Rakazo installed, or set SIM_UDID."
      : `Several simulators are booted; set SIM_UDID to one of: ${booted.map((d) => `${d.name} ${d.udid}`).join(", ")}`,
  );
}

function pointAppAtMetro(udid: string, port: number) {
  return promisify(execFile)("xcrun", [
    "simctl",
    "spawn",
    udid,
    "defaults",
    "write",
    APP_ID,
    "RCT_jsLocation",
    `localhost:${port}`,
  ]);
}

function restoreAppMetro(udid: string) {
  return bestEffort(
    "restore Metro port",
    promisify(execFile)("xcrun", [
      "simctl",
      "spawn",
      udid,
      "defaults",
      "delete",
      APP_ID,
      "RCT_jsLocation",
    ]),
  );
}

async function startServer(input: {
  name: string;
  args: string[];
  port: number;
  log: string;
  env: Record<string, string>;
  ready: () => Promise<boolean>;
}): Promise<{ stop: () => void }> {
  if (await input.ready()) {
    throw new Error(`${input.name} is already running on port ${input.port}. Stop it first.`);
  }
  const log = createWriteStream(input.log);
  const child = spawn("pnpm", input.args, {
    cwd: ROOT,
    env: { ...process.env, NODE_ENV: "development", ...input.env },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  const stop = () => {
    running.delete(stop);
    try {
      if (child.pid) process.kill(-child.pid, "SIGTERM");
    } catch {
      // Already gone.
    }
  };
  running.add(stop);
  child.stdout?.pipe(log);
  child.stderr?.pipe(log);
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (await input.ready()) return { stop };
    if (child.exitCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  stop();
  const tail = await readFile(input.log, "utf8").catch(() => "");
  throw new Error(`${input.name} did not start; see ${input.log}\n${tail.slice(-800)}`);
}

function parseArgs(argv: string[]): { surfaces: Surface[]; out?: string } {
  const surfaces: Surface[] = [];
  let out: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg || arg === "--") continue;
    if (arg === "--mobile") surfaces.push("mobile");
    else if (arg === "--web") surfaces.push("web");
    else if (arg === "--out") {
      out = argv[i + 1];
      i += 1;
    } else if (arg.startsWith("--out=")) {
      out = arg.slice("--out=".length);
    } else {
      throw new Error(`Unknown argument ${arg}`);
    }
  }
  return { surfaces: surfaces.length ? surfaces : ["web", "mobile"], out };
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
