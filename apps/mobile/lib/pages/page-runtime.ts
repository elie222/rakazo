import { CHART_RUNTIME_PATH, PAGE_RUNTIME_PATH } from "@rakazo/core";
import { fetchServer } from "../api/server-headers";

type Runtime = { text: string; etag: string | null };

const runtimes = new Map<string, Runtime>();
const pending = new Map<string, Promise<string>>();

/**
 * A viewer's runtime from the user's own server; its document inlines it because the viewer's
 * policy loads nothing. Each use asks the server again with the last copy's tag, as its
 * `no-cache` asks, so a page never runs on a kit older than the server that checked it. Uses
 * that overlap share one request, and a failed request is retried next time.
 */
function loadRuntime(path: string, apiBase: string, fetcher: typeof fetch): Promise<string> {
  const url = new URL(path, apiBase).href;
  let runtime = pending.get(url);
  if (!runtime) {
    const cached = runtimes.get(url);
    runtime = fetchServer(
      url,
      cached?.etag ? { headers: { "if-none-match": cached.etag } } : {},
      apiBase,
      fetcher,
    )
      .then(async (response) => {
        if (response.status === 304 && cached) return cached.text;
        if (!response.ok) throw new Error(`Viewer runtime returned ${response.status}`);
        const text = await response.text();
        runtimes.set(url, { text, etag: response.headers.get("etag") });
        return text;
      })
      .finally(() => pending.delete(url));
    pending.set(url, runtime);
  }
  return runtime;
}

export function loadPageRuntime(apiBase: string, fetcher: typeof fetch = fetch): Promise<string> {
  return loadRuntime(PAGE_RUNTIME_PATH, apiBase, fetcher);
}

export function loadChartRuntime(apiBase: string, fetcher: typeof fetch = fetch): Promise<string> {
  return loadRuntime(CHART_RUNTIME_PATH, apiBase, fetcher);
}
