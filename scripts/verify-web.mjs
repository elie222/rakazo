#!/usr/bin/env node
// Local self-verification CLI for web features, wired to `scripts/feature-map/feature-map.mjs`.
// Captures light + dark screenshots and a console/pageerror/network report for any mapped feature.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { areas } from "./feature-map/feature-map.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const AUTH_PATHS = new Set(["/sign-in", "/sign-up", "/forgot-password", "/reset-password"]);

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

/** Resolve a feature-map entry to a navigable web path, or null if it needs parameters or has no route. */
export function resolveWebPath(feature) {
  for (const place of feature.web ?? []) {
    if (place.startsWith("overlay:")) {
      return `/app?${encodeURIComponent(place.slice("overlay:".length))}`;
    }
    if (place.startsWith("settings:")) {
      return `/app?settings=${encodeURIComponent(place.slice("settings:".length))}`;
    }
    if (place.startsWith("/")) {
      const withoutOptional = place.replace(/\/:[^/]+\?/g, "");
      if (/\/:[^/]+/.test(withoutOptional)) continue;
      return withoutOptional || "/";
    }
  }
  return null;
}

export function findFeature(featureId) {
  return listFeatures().find((entry) => entry.id === featureId) ?? null;
}

function readEnvPort() {
  const envPath = path.join(root, ".env");
  if (!existsSync(envPath)) return undefined;
  const match = /^WEB_PORT=(\d+)/m.exec(readFileSync(envPath, "utf8"));
  return match?.[1];
}

function isAuthPath(pathname) {
  for (const prefix of AUTH_PATHS) {
    if (pathname === prefix || pathname.startsWith(`${prefix}/`)) return true;
  }
  return false;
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

function sanitizeUrl(raw) {
  try {
    const parsed = new URL(raw);
    parsed.pathname = parsed.pathname
      .replace(/\/(invite|join|redeem|p)\/[^/]+/g, "/$1/<redacted>")
      .replace(/\/api\/v1\/pages\/shared\/[^/]+/g, "/api/v1/pages/shared/<redacted>");
    for (const key of ["token", "code", "next", "ticket"]) {
      if (parsed.searchParams.has(key)) parsed.searchParams.set(key, "<redacted>");
    }
    return parsed.toString();
  } catch {
    return raw;
  }
}

async function captureTheme(browser, targetUrl, scheme, viewport, options) {
  const context = await browser.newContext({
    viewport,
    colorScheme: scheme,
    ...(options.storageState ? { storageState: options.storageState } : {}),
  });
  // Clear persisted theme preference so Chromium's colorScheme drives light vs dark consistently.
  await context.addInitScript(() => {
    try {
      window.localStorage.removeItem("theme");
      window.localStorage.removeItem("rakazo:theme");
    } catch {
      // Storage may be unavailable on opaque origins.
    }
  });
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
      failedRequests.push({ status: res.status(), url: sanitizeUrl(res.url()) });
    }
  });
  page.on("requestfailed", (req) => {
    failedRequests.push({
      status: 0,
      url: sanitizeUrl(req.url()),
      failure: req.failure()?.errorText ?? "requestfailed",
    });
  });

  await page.goto(targetUrl, { waitUntil: "load", timeout: 30_000 });
  if (options.waitFor) {
    await page.waitForSelector(options.waitFor, { timeout: 15_000 });
  } else {
    await page
      .waitForFunction(() => (document.body?.textContent?.trim().length ?? 0) > 0, null, {
        timeout: 10_000,
      })
      .catch(() => undefined);
  }
  await page.evaluate(() =>
    Promise.resolve(document.fonts?.ready).then(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    ),
  );

  const buffer = await page.screenshot({ fullPage: true });
  const title = await page.title();
  const finalUrl = page.url();
  await context.close();

  const targetPath = new URL(targetUrl).pathname;
  const finalPath = new URL(finalUrl).pathname;
  const unexpectedAuthRedirect = !isAuthPath(targetPath) && isAuthPath(finalPath);

  return {
    scheme,
    title,
    finalUrl,
    unexpectedAuthRedirect,
    buffer,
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
      "storage-state": { type: "string" },
      "wait-for": { type: "string" },
      width: { type: "string", default: "1280" },
      height: { type: "string", default: "800" },
      "allow-errors": { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
    },
  });

  if (values.list) {
    for (const entry of listFeatures()) {
      const route = resolveWebPath(entry) ?? "(requires --path)";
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
        ? `Feature "${feature.id}" has no parameter-free web route (${feature.web.join(", ") || "none"}). Pass --path /route.\n`
        : "Usage: pnpm verify:web <feature-id> [--url http://127.0.0.1:5173] [--storage-state auth.json] [--out dir] | --list\n",
    );
    process.exitCode = 1;
    return;
  }

  const defaultPort = process.env.WEB_PORT ?? readEnvPort() ?? "5173";
  const baseUrl = (values.url ?? `http://127.0.0.1:${defaultPort}`).replace(/\/+$/, "");
  const targetUrl = `${baseUrl}${webPath.startsWith("/") ? webPath : `/${webPath}`}`;
  const slug =
    feature?.id ?? (webPath.replace(/[^a-z0-9-]+/gi, "-").replace(/^-|-$/g, "") || "root");
  const outDir = path.resolve(values.out ?? path.join(root, "test-report/verify", slug));
  const viewport = {
    width: Number(values.width) || 1280,
    height: Number(values.height) || 800,
  };
  const captureOptions = {
    storageState: values["storage-state"] ? path.resolve(values["storage-state"]) : undefined,
    waitFor: values["wait-for"],
  };

  if (values["dry-run"]) {
    process.stdout.write(
      `${JSON.stringify({ featureId: feature?.id ?? null, targetUrl, outDir, viewport }, null, 2)}\n`,
    );
    return;
  }

  const { chromium } = loadPlaywright();
  const browser = await chromium.launch({ chromiumSandbox: true });
  try {
    // Capture both themes in memory before writing so a partial failure never leaves mismatched files.
    const light = await captureTheme(browser, targetUrl, "light", viewport, captureOptions);
    const dark = await captureTheme(browser, targetUrl, "dark", viewport, captureOptions);

    mkdirSync(outDir, { recursive: true });
    const lightPath = path.join(outDir, "light.png");
    const darkPath = path.join(outDir, "dark.png");
    const reportPath = path.join(outDir, "report.json");
    writeFileSync(lightPath, light.buffer);
    writeFileSync(darkPath, dark.buffer);

    const summarize = (capture, screenshot) => ({
      scheme: capture.scheme,
      title: capture.title,
      finalUrl: sanitizeUrl(capture.finalUrl),
      unexpectedAuthRedirect: capture.unexpectedAuthRedirect,
      screenshot,
      consoleErrors: capture.consoleErrors,
      pageErrors: capture.pageErrors,
      failedRequests: capture.failedRequests,
    });
    const report = {
      featureId: feature?.id ?? null,
      targetUrl: sanitizeUrl(targetUrl),
      viewport,
      capturedAt: new Date().toISOString(),
      themes: {
        light: summarize(light, lightPath),
        dark: summarize(dark, darkPath),
      },
    };
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
    process.stdout.write(
      `Captured ${sanitizeUrl(targetUrl)}\n  light:  ${lightPath}\n  dark:   ${darkPath}\n  report: ${reportPath}\n`,
    );

    const authRedirected = light.unexpectedAuthRedirect || dark.unexpectedAuthRedirect;
    const totalErrors =
      light.pageErrors.length +
      dark.pageErrors.length +
      light.consoleErrors.length +
      dark.consoleErrors.length +
      light.failedRequests.length +
      dark.failedRequests.length;
    if ((authRedirected || totalErrors > 0) && !values["allow-errors"]) {
      if (authRedirected) {
        process.stderr.write(
          `Redirected to sign-in (${sanitizeUrl(light.finalUrl)}). Pass --storage-state <file> for authenticated routes.\n`,
        );
      }
      if (totalErrors > 0) {
        process.stderr.write(
          `Found ${totalErrors} console/page/HTTP error(s); see ${reportPath}\n`,
        );
      }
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
