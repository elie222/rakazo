import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import type { PageLibrary } from "@rakazo/core/page-viewer";
import { CHART_RUNTIME_PATH, PAGE_LIBRARIES, PAGE_RUNTIME_PATH } from "@rakazo/core/page-viewer";
import {
  buildChartRuntime,
  buildPageLibrary,
  buildPageRuntime,
} from "@rakazo/page-kit/runtime-build";
import type { Hono } from "hono";
import { matchesIfNoneMatch } from "./conditional-request.js";

/**
 * The mobile app draws a chat diagram in a WebView that loads Mermaid from the server it already
 * talks to, so the app ships without a copy and no third-party CDN sees the request.
 */
export const DIAGRAM_SCRIPT_PATH = "/api/v1/assets/mermaid.js";

const require = createRequire(import.meta.url);

type Script = { body: Uint8Array<ArrayBuffer>; etag: string; cacheControl: string };

function cachedScript(load: () => Promise<Script>): () => Promise<Script> {
  let script: Promise<Script> | undefined;
  return () => {
    script ??= load().catch((error: unknown) => {
      script = undefined;
      throw error;
    });
    return script;
  };
}

const loadDiagramScript = cachedScript(async () => {
  const { version } = require("mermaid/package.json") as { version: string };
  const file = await readFile(require.resolve("mermaid/dist/mermaid.min.js"));
  return {
    body: new Uint8Array(file),
    etag: `"mermaid-${version}"`,
    cacheControl: "public, max-age=86400",
  };
});

// Built with the server bundle, so no compiler runs in production; development builds it once per
// process. Revalidated on every use, so a page never renders with a kit older than the server that
// checked it.
declare const __RAKAZO_PAGE_RUNTIME__: string;

declare const __RAKAZO_PAGE_LIBRARIES__: Record<PageLibrary, string>;

declare const __RAKAZO_CHART_RUNTIME__: string;

function viewerScript(name: string, build: () => Promise<string>) {
  return cachedScript(async () => {
    const body = new TextEncoder().encode(await build());
    const hash = createHash("sha256").update(body).digest("base64url").slice(0, 22);
    return { body, etag: `"${name}-${hash}"`, cacheControl: "public, no-cache" };
  });
}

const pageRuntimes = new Map<string, () => Promise<Script>>();

function loadPageRuntime(asked = "") {
  const wanted = asked.split(",");
  const libraries = PAGE_LIBRARIES.filter((name) => wanted.includes(name));
  const key = libraries.join();
  let load = pageRuntimes.get(key);
  if (!load) {
    load = viewerScript("page-runtime", async () => {
      const scripts = await Promise.all([
        ...libraries.map((name) =>
          typeof __RAKAZO_PAGE_LIBRARIES__ === "object"
            ? __RAKAZO_PAGE_LIBRARIES__[name]
            : buildPageLibrary(name),
        ),
        typeof __RAKAZO_PAGE_RUNTIME__ === "string" ? __RAKAZO_PAGE_RUNTIME__ : buildPageRuntime(),
      ]);
      return scripts.join("\n");
    });
    pageRuntimes.set(key, load);
  }
  return load();
}
const loadChartRuntime = viewerScript("chart-runtime", async () =>
  typeof __RAKAZO_CHART_RUNTIME__ === "string" ? __RAKAZO_CHART_RUNTIME__ : buildChartRuntime(),
);

/** Public scripts with the same bytes for every caller. */
export function mountScriptAssets(app: Hono) {
  for (const [path, load] of [
    [DIAGRAM_SCRIPT_PATH, loadDiagramScript],
    [PAGE_RUNTIME_PATH, loadPageRuntime],
    [CHART_RUNTIME_PATH, loadChartRuntime],
  ] as const) {
    app.get(path, async (c) => {
      const { body, etag, cacheControl } = await load(c.req.query("libraries"));
      const headers = { "cache-control": cacheControl, etag, "x-content-type-options": "nosniff" };
      if (matchesIfNoneMatch(c.req.header("if-none-match"), etag)) {
        return c.body(null, 304, headers);
      }
      return c.body(body, 200, { ...headers, "content-type": "text/javascript; charset=utf-8" });
    });
  }
}
