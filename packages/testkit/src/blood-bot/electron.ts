import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Page } from "@playwright/test";
import { _electron } from "@playwright/test";
import { repositoryRoot, stopProcess } from "../performance/performance-stack.js";

const installed = "/Applications/Rakazo.app/Contents";
const perf = process.argv.includes("--perf");
const origin = "http://127.0.0.1:5173";
const desktop = path.join(repositoryRoot, "apps/desktop");

export async function captureElectron(apiUrl: string) {
  const dir = path.join(repositoryRoot, "test-report/blood-bot/electron");
  await mkdir(dir, { recursive: true });
  const profile = await mkdtemp(path.join(tmpdir(), "rakazo-electron-"));
  const { HOME, PATH, TMPDIR } = process.env;
  if (!HOME || !PATH || !TMPDIR) throw Error("Set HOME, PATH and TMPDIR for the desktop fixture.");
  const env = { HOME, PATH, TMPDIR };
  // Wait for this renderer to bind. A pre-existing server on the port must never receive the login.
  const vite = spawn(
    process.execPath,
    [
      "node_modules/vite/bin/vite.js",
      ...(perf ? ["preview", "--outDir", path.join(installed, "Resources/web")] : []),
      "--host",
      "127.0.0.1",
      "--port",
      "5173",
      "--strictPort",
    ],
    {
      cwd: path.join(repositoryRoot, "apps/web"),
      env: {
        ...env,
        NO_COLOR: "1",
        SCREEN_PROXY_SECRET: process.env.SCREEN_PROXY_SECRET,
        API_PROXY_TARGET: apiUrl,
      },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  try {
    for await (const line of createInterface({ input: vite.stdout })) {
      if (!line.includes(origin)) continue;
      const app = await _electron.launch({
        cwd: desktop,
        args: perf ? [] : ["."],
        executablePath: perf
          ? path.join(installed, "MacOS/Rakazo")
          : createRequire(path.join(desktop, "package.json"))("electron"),
        env: {
          ...env,
          RAKAZO_PERFORMANCE_USER_DATA: profile,
          RAKAZO_DISABLE_AUTO_UPDATE: "1",
          ...(perf
            ? { HOME: profile, NODE_COMPILE_CACHE: path.join(profile, "compile-cache") }
            : {}),
          RAKAZO_WEB_URL: origin,
          RAKAZO_DISABLE_WARM_WINDOW: "1",
        },
      });
      try {
        const page = await app.firstWindow();
        await page.waitForLoadState();
        await app.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()[0]!.setContentSize(1120, 740),
        );
        if (perf) {
          if (
            (await app.evaluate(({ app }) => app.getPath("userData"))) !== profile ||
            new URL(page.url()).origin !== origin
          )
            throw Error("Expected disposable profile and loopback web server.");
          await signIn(page);
          await (await import("./benchmark.js")).measureElectron(
            page,
            app.process().pid,
            await app.evaluate(({ app }) => app.getVersion()),
          );
          return;
        }
        await walkthrough(page, dir);
        console.log("Electron references", dir);
      } finally {
        if (perf) await stopProcess(app.process());
        else await app.close();
      }
      return;
    }
    throw Error("Could not start the local renderer on port 5173.");
  } finally {
    await stopProcess(vite);
    await rm(profile, { recursive: true, force: true });
  }
}

async function signIn(page: Page) {
  await page.getByRole("link", { name: "Sign in" }).click();
  await page.getByPlaceholder("Your email address").fill("demo@example.test");
  await page.getByPlaceholder("Password").fill("demo-password-1234");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("button", { name: "Dismiss", exact: true }).waitFor();
}

async function walkthrough(page: Page, dir: string) {
  const click = (name: string) => page.getByRole("button", { name, exact: true }).click();
  const text = (value: string) => page.getByText(value, { exact: true }).first().click();
  const account = () => click("Account menu for demo@example.test");
  let suffix = "";
  async function shot(name: string) {
    await page.mouse.move(1, 2);
    await page.evaluate(async () => {
      await document.fonts.ready;
    });
    // Let the sheets, pressed states and scroll indicators settle before capture.
    await page.waitForTimeout(500);
    await page.screenshot({ path: path.join(dir, `${name}${suffix}.png`), scale: "css" });
    console.log("Captured", name + suffix);
  }
  await signIn(page);
  await shot("00-start");
  await click("Dismiss");
  await text("Writer");
  for (const theme of ["Light", "Dark"]) {
    suffix = theme === "Light" ? "" : "-dark";
    await account();
    await click("Settings");
    await click(theme);
    await shot("09-settings");
    if (theme === "Dark") {
      await click("Bot style Original");
      await shot("10-style");
      await click("Bot style Original");
      for (const section of ["Models", "Approvals", "Computers", "Spaces", "Memory", "Usage"]) {
        await click(section);
        await page.getByRole("heading", { name: section, exact: true }).first().waitFor();
        await shot(`settings-${section.toLowerCase()}`);
      }
      await click("General");
    }
    await click("Close user settings");
    await shot("01-chat");
    await account();
    await shot("08-account");
    await page.keyboard.press("Escape");
    await click("Writer");
    await shot("05-right");
    await click("Settings");
    await shot("06-bot-settings");
    await click("Settings");
    await click("More actions");
    await shot("07-actions");
    await page.keyboard.press("Escape");
    await click("Close panel");
    await text("Launch team");
    await shot("11-group");
    await click("Launch team");
    await shot("12-group-panel");
    await click("Close panel");
    await text("Writer");
    await click("Search");
    await shot("13-search");
    await page.keyboard.press("Escape");
    await click("Activity");
    await shot("14-activity");
    await click("Activity");
    await click("Connect apps");
    await page.getByRole("dialog", { name: "Integrations" }).waitFor();
    await shot("15-connect");
    await click("Close integrations");
    await click("Create");
    await shot("02-create");
    await text("New bot");
    await shot("03-new-bot");
    await page.getByRole("textbox", { name: "Name" }).fill("Piper");
    await click("Shape 2");
    await click("Color #1CC3B0");
    await shot("04-piper");
    if (theme === "Light") await click("Cancel");
  }
  await page.getByRole("dialog").getByRole("button", { name: "Create", exact: true }).click();
  await page.getByText("Hi! What would you like me to help with first?", { exact: true }).waitFor();
  await shot("16-created");
  await click("Piper");
  await shot("17-piper-right");
  await click("Customize bot avatar");
  await shot("18-avatar");
}
