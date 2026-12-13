import type {
  AdapterContext,
  BrowserActRequest,
  BrowserActResult,
  BrowserNavigateRequest,
  BrowserNavigateResult,
  BrowserProvider,
  BrowserSnapshotNode,
  BrowserSnapshotRequest,
  BrowserSnapshotResult,
  ComputerRef,
} from "@rakazo/adapter-kit";
import { getLogger } from "@rakazo/logging";
import type { FakeBrowserProviderOptions } from "./fake-browser.js";
import { FakeBrowserProvider } from "./fake-browser.js";

const DEFAULT_AICONTROL_URL = "http://127.0.0.1:9377";
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

function safeHost(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined;
  try {
    return new URL(rawUrl).host || undefined;
  } catch {
    return undefined;
  }
}

function logBrowserFailure(
  browserOp: string,
  detail: string,
  extra?: { status?: number; url?: string },
): void {
  const host = safeHost(extra?.url);
  getLogger().warn("browser.aicontrol.failed", {
    browserOp,
    "error.detail": detail,
    ...(extra?.status !== undefined ? { status: extra.status } : {}),
    ...(host ? { host } : {}),
  });
}

export type AicontrolBrowserProviderOptions = FakeBrowserProviderOptions & {
  /** Base URL for the aicontrol-browser HTTP server (default: AICONTROL_BROWSER_URL or http://127.0.0.1:9377). */
  baseUrl?: string;
  /** Optional API key passed as Authorization: Bearer <key> (default: AICONTROL_API_KEY). */
  apiKey?: string;
  /** Request timeout in milliseconds (default: 30000). */
  timeoutMs?: number;
  /** Custom fetch implementation for testing. */
  fetchFn?: typeof fetch;
};

type AicontrolTabResponse = {
  tabId?: string;
  id?: string;
  url?: string;
  title?: string;
  error?: string;
};

type AicontrolSnapshotResponse = {
  url?: string;
  title?: string;
  snapshot?: string;
  error?: string;
};

/**
 * Parses aicontrol-browser accessibility snapshot lines (e.g. `- link "More info" [e1]`)
 * into structured `BrowserSnapshotNode` records while preserving the compact tree string.
 */
export function parseAicontrolSnapshot(snapshotText: string): BrowserSnapshotNode[] {
  const nodes: BrowserSnapshotNode[] = [];
  for (const rawLine of snapshotText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const refMatch = /\[([a-zA-Z]\w*)\]\s*$/.exec(line);
    if (!refMatch?.[1]) continue;
    const ref = refMatch[1];
    const withoutRef = line.slice(0, refMatch.index).replace(/^-\s*/, "").trim();
    const quoted = /^([a-zA-Z0-9_-]+)\s+"((?:[^"\\]|\\.)*)"(?:\s*:\s*(.*))?$/.exec(withoutRef);
    if (quoted) {
      nodes.push({
        ref,
        role: quoted[1] ?? "generic",
        name: (quoted[2] ?? "").replace(/\\"/g, '"'),
        ...(quoted[3] ? { value: quoted[3].trim() } : {}),
      });
      continue;
    }
    const colonMatch = /^([a-zA-Z0-9_-]+)\s*:\s*(.+)$/.exec(withoutRef);
    if (colonMatch) {
      nodes.push({
        ref,
        role: colonMatch[1] ?? "generic",
        name: (colonMatch[2] ?? "").trim(),
      });
      continue;
    }
    const role = withoutRef.split(/\s+/)[0] || "generic";
    const name = withoutRef.slice(role.length).trim();
    nodes.push({ ref, role, name });
  }
  return nodes;
}

/**
 * Page-browser adapter backed by `gogibeta/aicontrol-browser` (anti-detection Firefox engine
 * with in-process Turnstile/Cloudflare captcha solving, stable element refs, and per-bot
 * session isolation). Falls back to `computer_act` if the server is unavailable.
 */
export class AicontrolBrowserProvider implements BrowserProvider {
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly fake: FakeBrowserProvider;
  private readonly tabByComputer = new Map<string, string>();
  private readonly lastUrlByComputer = new Map<string, string>();

  constructor(options: AicontrolBrowserProviderOptions = {}) {
    const { baseUrl, apiKey, timeoutMs, fetchFn, ...fakeOptions } = options;
    this.baseUrl = (baseUrl ?? process.env.AICONTROL_BROWSER_URL ?? DEFAULT_AICONTROL_URL)
      .trim()
      .replace(/\/+$/, "");
    const resolvedKey = (apiKey ?? process.env.AICONTROL_API_KEY)?.trim();
    this.apiKey = resolvedKey || undefined;
    this.timeoutMs = timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.fetchFn = fetchFn ?? fetch;
    this.fake = new FakeBrowserProvider(fakeOptions);
  }

  describe() {
    return {
      id: "aicontrol",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: {
        page: true,
        refs: true,
        keyless: true,
      },
    };
  }

  async navigate(
    computer: ComputerRef,
    request: BrowserNavigateRequest,
    context: AdapterContext,
  ): Promise<BrowserNavigateResult> {
    if (computer.kind === "fake") {
      return this.fake.navigate(computer, request, context);
    }
    context.signal.throwIfAborted();
    const userId = computer.id;
    try {
      let tabId = this.tabByComputer.get(userId);
      let navData: AicontrolTabResponse | undefined;
      if (tabId) {
        const res = await this.requestJson<AicontrolTabResponse>(
          "POST",
          `/tabs/${encodeURIComponent(tabId)}/navigate`,
          { userId, url: request.url },
          context.signal,
        );
        if (res.status === 404) {
          this.tabByComputer.delete(userId);
          tabId = undefined;
        } else if (!res.ok) {
          const detail = res.data?.error || `aicontrol-browser navigate failed (${res.status})`;
          logBrowserFailure("browser_navigate", detail, { status: res.status, url: request.url });
          return {
            url: request.url,
            title: "",
            fallback: "computer_act",
            error: detail,
          };
        } else {
          navData = res.data;
        }
      }
      if (!tabId) {
        const created = await this.requestJson<AicontrolTabResponse>(
          "POST",
          "/tabs",
          { userId, sessionKey: userId, url: request.url },
          context.signal,
        );
        const createdId = created.data?.tabId || created.data?.id;
        if (!created.ok || !createdId) {
          const detail =
            created.data?.error || `aicontrol-browser tab create failed (${created.status})`;
          logBrowserFailure("browser_navigate.create_tab", detail, {
            status: created.status,
            url: request.url,
          });
          return {
            url: request.url,
            title: "",
            fallback: "computer_act",
            error: detail,
          };
        }
        tabId = createdId;
        this.tabByComputer.set(userId, tabId);
        navData = created.data;
      }

      const snap = await this.fetchSnapshot(userId, tabId, undefined, context.signal);
      const url = snap?.url || navData?.url || request.url;
      const title = snap?.title || navData?.title || "";
      this.lastUrlByComputer.set(userId, url);
      return {
        url,
        title,
        ...(snap ? { tree: snap.tree, elements: snap.elements } : {}),
      };
    } catch (error) {
      context.signal.throwIfAborted();
      const detail = error instanceof Error ? error.message : String(error);
      logBrowserFailure("browser_navigate", detail, { url: request.url });
      return {
        url: request.url,
        title: "",
        fallback: "computer_act",
        error: detail,
      };
    }
  }

  async snapshot(
    computer: ComputerRef,
    request: BrowserSnapshotRequest,
    context: AdapterContext,
  ): Promise<BrowserSnapshotResult> {
    if (computer.kind === "fake") {
      return this.fake.snapshot(computer, request, context);
    }
    context.signal.throwIfAborted();
    const userId = computer.id;
    const tabId = this.tabByComputer.get(userId);
    if (!tabId) {
      return {
        url: "",
        title: "",
        tree: "",
        elements: [],
        fallback: "computer_act",
        error:
          "No active aicontrol-browser tab for this computer yet; call browser_navigate first.",
      };
    }
    try {
      const snap = await this.fetchSnapshot(userId, tabId, request.query, context.signal);
      if (!snap) {
        const lastUrl = this.lastUrlByComputer.get(userId) ?? "";
        logBrowserFailure("browser_snapshot", "aicontrol-browser snapshot failed.", {
          url: lastUrl,
        });
        return {
          url: lastUrl,
          title: "",
          tree: "",
          elements: [],
          fallback: "computer_act",
          error: "aicontrol-browser snapshot failed.",
        };
      }
      this.lastUrlByComputer.set(userId, snap.url);
      return snap;
    } catch (error) {
      context.signal.throwIfAborted();
      const lastUrl = this.lastUrlByComputer.get(userId) ?? "";
      const detail = error instanceof Error ? error.message : String(error);
      logBrowserFailure("browser_snapshot", detail, { url: lastUrl });
      return {
        url: lastUrl,
        title: "",
        tree: "",
        elements: [],
        fallback: "computer_act",
        error: detail,
      };
    }
  }

  async act(
    computer: ComputerRef,
    request: BrowserActRequest,
    context: AdapterContext,
  ): Promise<BrowserActResult> {
    if (computer.kind === "fake") {
      return this.fake.act(computer, request, context);
    }
    context.signal.throwIfAborted();
    const userId = computer.id;
    const tabId = this.tabByComputer.get(userId);
    if (!tabId) {
      return {
        ok: false,
        completed: 0,
        uncertain: false,
        url: "",
        title: "",
        fallback: "computer_act",
        error:
          "No active aicontrol-browser tab for this computer yet; call browser_navigate first.",
      };
    }

    let completed = 0;
    try {
      for (const step of request.actions) {
        context.signal.throwIfAborted();
        if (step.kind === "pay_token" || (step.kind === "fill" && step.ref === undefined)) {
          return {
            ok: false,
            completed,
            uncertain: false,
            url: this.lastUrlByComputer.get(userId) ?? "",
            title: "",
            fallback: "computer_act",
            error: `Step "${step.kind}" without element ref requires computer_act.`,
          };
        }
        if ((step.kind === "fill" || step.kind === "type") && step.origin) {
          const currentUrl = this.lastUrlByComputer.get(userId) ?? "";
          let currentOrigin = "";
          try {
            currentOrigin = new URL(currentUrl).origin;
          } catch {
            currentOrigin = "";
          }
          if (currentOrigin !== step.origin) {
            return {
              ok: false,
              completed,
              uncertain: false,
              url: currentUrl,
              title: "",
              error: `Refused ${step.kind}: current origin "${currentOrigin || "unknown"}" does not match expected "${step.origin}".`,
            };
          }
        }

        let res: { ok: boolean; status: number; data?: { error?: string } };
        if (step.kind === "click") {
          res = await this.requestJson(
            "POST",
            `/tabs/${encodeURIComponent(tabId)}/click`,
            { userId, ref: step.ref },
            context.signal,
          );
        } else if (step.kind === "fill" || step.kind === "type") {
          res = await this.requestJson(
            "POST",
            `/tabs/${encodeURIComponent(tabId)}/type`,
            { userId, ref: step.ref, text: step.text, clear: step.kind === "fill" },
            context.signal,
          );
        } else if (step.kind === "upload") {
          res = await this.requestJson(
            "POST",
            `/tabs/${encodeURIComponent(tabId)}/upload`,
            { userId, ref: step.ref, paths: step.paths },
            context.signal,
          );
        } else {
          return {
            ok: false,
            completed,
            uncertain: false,
            url: this.lastUrlByComputer.get(userId) ?? "",
            title: "",
            fallback: "computer_act",
            error: "Unsupported browser action step.",
          };
        }

        if (!res.ok) {
          if (res.status === 404) this.tabByComputer.delete(userId);
          const lastUrl = this.lastUrlByComputer.get(userId) ?? "";
          const detail = res.data?.error || `aicontrol-browser ${step.kind} failed (${res.status})`;
          logBrowserFailure(`browser_act.${step.kind}`, detail, {
            status: res.status,
            url: lastUrl,
          });
          return {
            ok: false,
            completed,
            uncertain: res.status >= 500,
            url: lastUrl,
            title: "",
            ...(res.status >= 500 ? { fallback: "computer_act" as const } : {}),
            error: detail,
          };
        }
        completed += 1;
      }

      const snap = await this.fetchSnapshot(userId, tabId, undefined, context.signal);
      const url = snap?.url || this.lastUrlByComputer.get(userId) || "";
      this.lastUrlByComputer.set(userId, url);
      return {
        ok: true,
        completed,
        url,
        title: snap?.title ?? "",
        ...(snap ? { tree: snap.tree, elements: snap.elements } : {}),
      };
    } catch (error) {
      context.signal.throwIfAborted();
      const lastUrl = this.lastUrlByComputer.get(userId) ?? "";
      const detail = error instanceof Error ? error.message : String(error);
      logBrowserFailure("browser_act", detail, { url: lastUrl });
      return {
        ok: false,
        completed,
        uncertain: true,
        url: lastUrl,
        title: "",
        fallback: "computer_act",
        error: detail,
      };
    }
  }

  async stopSession(computer: ComputerRef, _context: AdapterContext): Promise<void> {
    if (computer.kind === "fake") return;
    const userId = computer.id;
    const tabId = this.tabByComputer.get(userId);
    this.tabByComputer.delete(userId);
    this.lastUrlByComputer.delete(userId);
    if (!tabId) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    try {
      await this.requestJson<AicontrolTabResponse>(
        "DELETE",
        `/tabs/${encodeURIComponent(tabId)}?userId=${encodeURIComponent(userId)}`,
        undefined,
        controller.signal,
      );
    } catch {
      // Best-effort cleanup; never throw during run teardown.
    } finally {
      clearTimeout(timer);
    }
  }

  private async fetchSnapshot(
    userId: string,
    tabId: string,
    query: string | undefined,
    signal: AbortSignal,
  ): Promise<BrowserSnapshotResult | null> {
    const res = await this.requestJson<AicontrolSnapshotResponse>(
      "GET",
      `/tabs/${encodeURIComponent(tabId)}/snapshot?userId=${encodeURIComponent(userId)}`,
      undefined,
      signal,
    );
    if (!res.ok || !res.data) {
      if (res.status === 404) this.tabByComputer.delete(userId);
      return null;
    }
    const rawTree = typeof res.data.snapshot === "string" ? res.data.snapshot : "";
    let elements = parseAicontrolSnapshot(rawTree);
    let tree = rawTree;
    if (query?.trim()) {
      const needle = query.trim().toLowerCase();
      elements = elements.filter(
        (el) =>
          el.name.toLowerCase().includes(needle) ||
          el.role.toLowerCase().includes(needle) ||
          (el.value?.toLowerCase().includes(needle) ?? false),
      );
      tree = rawTree
        .split(/\r?\n/)
        .filter((line) => line.toLowerCase().includes(needle))
        .join("\n");
    }
    return {
      url:
        typeof res.data.url === "string"
          ? res.data.url
          : (this.lastUrlByComputer.get(userId) ?? ""),
      title: typeof res.data.title === "string" ? res.data.title : "",
      tree,
      elements,
    };
  }

  private async requestJson<T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body: unknown,
    signal: AbortSignal,
  ): Promise<{ ok: boolean; status: number; data?: T }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const onAbort = () => controller.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      const headers: Record<string, string> = {};
      if (body !== undefined) headers["Content-Type"] = "application/json";
      if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
      const response = await this.fetchFn(`${this.baseUrl}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });
      const text = await response.text();
      let data: T | undefined;
      if (text) {
        try {
          data = JSON.parse(text) as T;
        } catch {
          data = undefined;
        }
      }
      return { ok: response.ok, status: response.status, data };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }
}
