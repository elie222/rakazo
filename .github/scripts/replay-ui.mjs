// Run only in the unprivileged PR build. Both Vite servers load code from the PR.
import { cp, mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const [before, after, output] = process.argv.slice(2).map((dir) => resolve(dir));
const { chromium } = createRequire(resolve("apps/web/package.json"))("@playwright/test");
const fixtures = "apps/web/e2e/fixtures";
for (const dir of [before, after]) {
  if (dir !== process.cwd())
    await cp(resolve(fixtures), resolve(dir, fixtures), { recursive: true });
}
const browser = await chromium.launch();
const candidates = [];
const options = { animations: "disabled", caret: "hide" };

async function record(page, row, button, name) {
  await button.click({ trial: true });
  const start = await row.boundingBox();
  await page.screencast.showActions({ duration: 400 });
  await page.screencast.start({ path: resolve(output, `${name}.webm`), size: page.viewportSize() });
  try {
    await delay(400);
    await button.click({ timeout: 1200 });
    await page.mouse.move(0, 0);
    await delay(700);
    const end = await row.boundingBox();
    const y = Math.floor(Math.min(start.y, end.y));
    const h = Math.ceil(Math.max(start.y + start.height, end.y + end.height)) - y;
    if (
      y >= 0 &&
      y + h <= page.viewportSize().height &&
      (await button.getAttribute("aria-expanded")) === "true"
    )
      await writeFile(
        resolve(output, `${name}.crop`),
        [start.width, h, start.x, y].map(Math.floor).join(":"),
      );
  } finally {
    await page.screencast.stop();
  }
}

async function capture(dir, baseline) {
  const root = resolve(dir, "apps/web");
  process.chdir(root);
  const { createServer } = await import(
    createRequire(resolve(root, "package.json")).resolve("vite")
  );
  const server = await createServer({ root, server: { host: "127.0.0.1", port: 0 } });
  const page = await browser.newPage({
    viewport: { width: 992, height: 1000 },
    locale: "en-US",
    timezoneId: "UTC",
  });
  const views = new Map();
  try {
    await server.listen();
    await page.goto(
      new URL("/e2e/fixtures/gallery.html?theme=light", server.resolvedUrls.local[0]).href,
    );
    await page.addStyleTag({
      content: '[aria-label="Jump to latest"] { visibility: hidden !important }',
    });
    const links = page.getByRole("navigation").locator("button:not([aria-pressed])");
    await links.first().waitFor();
    for (const link of await links.all()) {
      await link.click();
      const rows = page.getByTestId("gallery-frame").locator('[data-message-id^="message-"]');
      await rows.first().waitFor();
      // Cards load on first use. Measure the message, not the empty Suspense row.
      await page
        .waitForFunction(
          () =>
            [...document.querySelectorAll('[data-message-id^="message-"]')].every(
              (row) => row.clientHeight > 0,
            ),
          null,
          { timeout: 2500 },
        )
        .catch(() => {});
      await page.evaluate(() => document.fonts.ready);
      for (const row of await rows.all()) {
        const id = `${await link.textContent()}-${await row.getAttribute("data-message-id")}`;
        const old = baseline?.get(id);
        if (baseline && !old) continue;
        if (!(await row.isVisible())) continue;
        const text = await row.ariaSnapshot();
        const height = await row.evaluate((el) => el.offsetHeight);
        if (old && old.text === text && Math.abs(old.height - height) < 2) continue;
        const png = await row.screenshot(options);
        const disclosure = row.locator('button[data-slot="collapsible-trigger"]');
        const expandable =
          (await disclosure.count()) === 1 &&
          (await disclosure.getAttribute("aria-expanded")) === "false";
        if (!baseline) {
          views.set(id, { png, expandable, text, height });
          continue;
        }
        if (old.png.equals(png) || !png.equals(await row.screenshot(options))) continue;
        const name = `view-${candidates.length + 1}`;
        console.log(name, id);
        candidates.push(name);
        await writeFile(resolve(output, `${name}-before.png`), old.png);
        await writeFile(resolve(output, `${name}-after.png`), png);
        if (expandable && !old.expandable) await record(page, row, disclosure, name);
        if (candidates.length === 8) return;
      }
    }
    return views;
  } finally {
    await page.close();
    await server.close();
  }
}

try {
  await mkdir(output, { recursive: true });
  const baseline = await capture(before);
  await capture(after, baseline);
  console.log("Matched", baseline.size, "messages,", candidates.length, "candidate pairs");
} finally {
  await browser.close();
}
