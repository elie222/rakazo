#!/usr/bin/env node
// Local self-verification CLI for web features, wired to `scripts/feature-map/feature-map.mjs`.
// Captures light + dark screenshots and a console/pageerror/network report for any mapped feature.
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { areas } from "./feature-map/feature-map.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function listFeatures() {
  return areas.flatMap((group) =>
    group.features.map((feature) => ({
      area: group.area,
      id: feature.id,
      name: feature.name,
      web: feature.web ?? [],
    })),
  );
}

/** Resolve a feature-map entry to a navigable web path, or null if no direct route exists. */
export function resolveWebPath(feature) {
  for (const place of feature.web ?? []) {
    if (place.startsWith("/")) {
      return place.replace(/\/:[^/]+\?/g, "").replace(/\/:[^/]+/g, "/sample");
    }
    if (place.startsWith("settings:")) {
      return `/app?settings=${encodeURIComponent(place.slice("settings:".length))}`;
    }
  }
  return null;
}

export function findFeature(featureId) {
  return listFeatures().find((entry) => entry.id === featureId) ?? null;
}

function loadPlaywright() {
  const candidates = [
    path.join(root, "apps/web/package.json"),
    path.join(root, "packages/testkit/package.json"),
    path.join(root, "package.json"),
  ];
  for (const pkgPath of candidates) {
    try {
      const req = createRequire(pkgPath);
      return req("@playwright/test");
    } catch {
      // Try next workspace package that declares @playwright/test.
    }
  }
  throw new Error(
    "Could not load @playwright/test from apps/web or packages/testkit. Run pnpm install first.",
  );
}

async function captureTheme(browser, targetUrl, scheme, viewport, outDir) {
  const context = await browser.newContext({ viewport, colorScheme: scheme });
  const page = await context.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  const failedRequests = [];

  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => {
    pageErrors.push(err instanceof Error ? err.message : String(err));
  });
  page.on("response", (res) => {
    if (res.status() >= 400) {
      failedRequests.push({ status: res.status(), url: res.url() });
    }
  });

  await page.goto(targetUrl, { waitUntil: "load", timeout: 30_000 });
  await page.evaluate(() =>
    Promise.resolve(document.fonts?.ready).then(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    ),
  );
  const screenshotPath = path.join(outDir, `${scheme}.png`);
  await page.screenshot({ path: screenshotPath, fullPage: true });
  const title = await page.title();
  const finalUrl = page.url();
  await context.close();

  return {
    scheme,
    title,
    finalUrl,
    screenshot: screenshotPath,
    consoleErrors,
    pageErrors,
    failedRequests,
  };
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      list: { type: "boolean", default: false },
      url: { type: "string" },
      path: { type: "string" },
      out: { type: "string" },
      width: { type: "string", default: "1280" },
      height: { type: "string", default: "800" },
      "allow-errors": { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
    },
  });

  if (values.list) {
    for (const entry of listFeatures()) {
      const route = resolveWebPath(entry) ?? "(no direct route)";
      process.stdout.write(`${entry.id}\t${route}\t${entry.name}\n`);
    }
    return;
  }

  const featureId = positionals[0];
  let webPath = values.path ?? null;
  let feature = null;

  if (featureId) {
    feature = findFeature(featureId);
    if (!feature) {
      process.stderr.write(
        `Unknown feature id "${featureId}". Run with --list to see valid ids.\n`,
      );
      process.exitCode = 1;
      return;
    }
    webPath = webPath ?? resolveWebPath(feature);
  }

  if (!webPath) {
    process.stderr.write(
      feature
        ? `Feature "${feature.id}" has no direct web route (${feature.web.join(", ") || "none"}). Pass --path /route.\n`
        : "Usage: pnpm verify:web <feature-id> [--url http://127.0.0.1:5173] [--out dir] | --list\n",
    );
    process.exitCode = 1;
    return;
  }

  const baseUrl = (values.url ?? `http://127.0.0.1:${process.env.WEB_PORT ?? "5173"}`).replace(
    /\/+$/,
    "",
  );
  const targetUrl = `${baseUrl}${webPath.startsWith("/") ? webPath : `/${webPath}`}`;
  const slug =
    feature?.id ?? (webPath.replace(/[^a-z0-9-]+/gi, "-").replace(/^-|-$/g, "") || "root");
  const outDir = path.resolve(values.out ?? path.join(root, "test-report/verify", slug));
  const viewport = {
    width: Number(values.width) || 1280,
    height: Number(values.height) || 800,
  };

  if (values["dry-run"]) {
    process.stdout.write(
      `${JSON.stringify({ featureId: feature?.id ?? null, targetUrl, outDir, viewport }, null, 2)}\n`,
    );
    return;
  }

  mkdirSync(outDir, { recursive: true });
  const { chromium } = loadPlaywright();
  const browser = await chromium.launch();
  try {
    const light = await captureTheme(browser, targetUrl, "light", viewport, outDir);
    const dark = await captureTheme(browser, targetUrl, "dark", viewport, outDir);
    const report = {
      featureId: feature?.id ?? null,
      targetUrl,
      viewport,
      capturedAt: new Date().toISOString(),
      themes: { light, dark },
    };
    const reportPath = path.join(outDir, "report.json");
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
    process.stdout.write(
      `Captured ${targetUrl}\n  light:  ${light.screenshot}\n  dark:   ${dark.screenshot}\n  report: ${reportPath}\n`,
    );

    const totalErrors =
      light.pageErrors.length +
      dark.pageErrors.length +
      light.consoleErrors.length +
      dark.consoleErrors.length;
    if (totalErrors > 0 && !values["allow-errors"]) {
      process.stderr.write(`Found ${totalErrors} console/page error(s); see ${reportPath}\n`);
      process.exitCode = 1;
    }
  } finally {
    await browser.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
