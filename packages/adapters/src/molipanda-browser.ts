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

const DEFAULT_MOLIPANDA_URL = "http://127.0.0.1:8765";
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const MCP_PROTOCOL_VERSION = "2025-03-26";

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
  getLogger().warn("browser.molipanda.failed", {
    browserOp,
    "error.detail": detail,
    ...(extra?.status !== undefined ? { status: extra.status } : {}),
    ...(host ? { host } : {}),
  });
}

export type MolipandaBrowserProviderOptions = FakeBrowserProviderOptions & {
  /** Base URL for the MoliPanda Streamable-HTTP MCP server (default: MOLIPANDA_URL or http://127.0.0.1:8765). */
  baseUrl?: string;
  /** Optional Bearer token for MoliPanda HTTP MCP (default: MOLIPANDA_MCP_TOKEN). */
  mcpToken?: string;
  /** Request timeout in milliseconds (default: 30000). */
  timeoutMs?: number;
  /** Custom fetch implementation for testing. */
  fetchFn?: typeof fetch;
};

type McpJsonRpcResponse = {
  jsonrpc?: string;
  id?: number | string;
  result?: {
    content?: Array<{ type?: string; text?: string }>;
    isError?: boolean;
    serverInfo?: { name?: string; version?: string };
  };
  error?: {
    code?: number;
    message?: string;
  };
};

type FastPageData = {
  url?: string;
  title?: string;
  interactive_tree?: string;
  bounded_text?: string;
  challenge_detected?: boolean;
  elements_count?: number;
};

/**
 * Parses MoliPanda interactive element tree lines (e.g. `[@1] <a> "Learn more" -> https://...`
 * or `[@2] <input type="text"> "Search" value="foo"`) into structured `BrowserSnapshotNode` records.
 */
export function parseMolipandaTree(treeText: string): BrowserSnapshotNode[] {
  const nodes: BrowserSnapshotNode[] = [];
  for (const rawLine of treeText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^\[(@\d+)\]\s+<([^>\s]+)(?:[^>]*)>\s*(.*)$/.exec(line);
    if (!match?.[1] || !match[2]) continue;
    const ref = match[1];
    const role = match[2].toLowerCase();
    const rest = (match[3] ?? "").trim();

    let name = "";
    let value: string | undefined;

    const quoted = /^"((?:[^"\\]|\\.)*)"(.*)$/.exec(rest);
    if (quoted) {
      name = (quoted[1] ?? "").replace(/\\"/g, '"');
      const trailing = (quoted[2] ?? "").trim();
      const valMatch = /value="((?:[^"\\]|\\.)*)"/.exec(trailing);
      if (valMatch?.[1] !== undefined) {
        value = valMatch[1].replace(/\\"/g, '"');
      }
    } else {
      name = rest.split(/\s+->\s+/)[0]?.trim() ?? "";
    }

    nodes.push({
      ref,
      role,
      name,
      ...(value !== undefined ? { value } : {}),
    });
  }
  return nodes;
}

function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  return trimmed.endsWith("/mcp") ? trimmed.slice(0, -4) : trimmed;
}

/**
 * Page-browser adapter backed by `gogibeta/molipanda` (pure-Rust anti-detect browser controller
 * built on the Moli engine, speaking Streamable-HTTP MCP `POST /mcp` with per-computer session
 * isolation via `Mcp-Session-Id`). Always delegates directly to MoliPanda without falling back
 * to desktop Chromium.
 */
export class MolipandaBrowserProvider implements BrowserProvider {
  private readonly baseUrl: string;
  private readonly mcpToken?: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly fake: FakeBrowserProvider;
  private readonly sessionByComputer = new Map<string, string>();
  private readonly lastUrlByComputer = new Map<string, string>();
  private nextRpcId = 1;

  constructor(options: MolipandaBrowserProviderOptions = {}) {
    const { baseUrl, mcpToken, timeoutMs, fetchFn, ...fakeOptions } = options;
    this.baseUrl = normalizeBaseUrl(baseUrl ?? process.env.MOLIPANDA_URL ?? DEFAULT_MOLIPANDA_URL);
    const resolvedToken = (mcpToken ?? process.env.MOLIPANDA_MCP_TOKEN)?.trim();
    this.mcpToken = resolvedToken || undefined;
    this.timeoutMs = timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.fetchFn = fetchFn ?? fetch;
    this.fake = new FakeBrowserProvider(fakeOptions);
  }

  describe() {
    return {
      id: "molipanda",
      contractVersion: "1",
      adapterVersion: "0.4.7",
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
    const computerId = computer.id;
    try {
      const gotoRes = await this.callTool(computerId, "goto", { url: request.url }, context.signal);
      if (!gotoRes.ok) {
        logBrowserFailure("browser_navigate", gotoRes.error, {
          status: gotoRes.status,
          url: request.url,
        });
        return {
          url: request.url,
          title: "",
          error: gotoRes.error,
        };
      }

      const snap = await this.fetchSnapshot(computerId, undefined, context.signal);
      let gotoUrl: string | undefined;
      let gotoTitle: string | undefined;
      try {
        const parsed = JSON.parse(gotoRes.text) as { url?: string; title?: string };
        gotoUrl = parsed.url;
        gotoTitle = parsed.title;
      } catch {
        // Non-JSON text payload from goto is fine; fast_page_data supplies metadata.
      }

      const url = snap?.url || gotoUrl || request.url;
      const title = snap?.title || gotoTitle || "";
      this.lastUrlByComputer.set(computerId, url);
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
    const computerId = computer.id;
    if (!this.sessionByComputer.has(computerId)) {
      return {
        url: "",
        title: "",
        tree: "",
        elements: [],
        error:
          "No active MoliPanda browser session for this computer yet; call browser_navigate first.",
      };
    }
    try {
      const snap = await this.fetchSnapshot(computerId, request.query, context.signal);
      if (!snap) {
        const lastUrl = this.lastUrlByComputer.get(computerId) ?? "";
        logBrowserFailure("browser_snapshot", "MoliPanda snapshot failed.", { url: lastUrl });
        return {
          url: lastUrl,
          title: "",
          tree: "",
          elements: [],
          error: "MoliPanda snapshot failed.",
        };
      }
      this.lastUrlByComputer.set(computerId, snap.url);
      return snap;
    } catch (error) {
      context.signal.throwIfAborted();
      const lastUrl = this.lastUrlByComputer.get(computerId) ?? "";
      const detail = error instanceof Error ? error.message : String(error);
      logBrowserFailure("browser_snapshot", detail, { url: lastUrl });
      return {
        url: lastUrl,
        title: "",
        tree: "",
        elements: [],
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
    const computerId = computer.id;
    if (!this.sessionByComputer.has(computerId)) {
      return {
        ok: false,
        completed: 0,
        uncertain: false,
        url: "",
        title: "",
        error:
          "No active MoliPanda browser session for this computer yet; call browser_navigate first.",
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
            url: this.lastUrlByComputer.get(computerId) ?? "",
            title: "",
            error: `Step "${step.kind}" requires an element ref in MoliPanda.`,
          };
        }
        if ((step.kind === "fill" || step.kind === "type") && step.origin) {
          const currentUrl = this.lastUrlByComputer.get(computerId) ?? "";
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

        let res: { ok: true; text: string } | { ok: false; status: number; error: string };
        if (step.kind === "click") {
          res = await this.callTool(computerId, "click", { target: step.ref }, context.signal);
        } else if (step.kind === "fill") {
          res = await this.callTool(
            computerId,
            "fill",
            { target: step.ref, value: step.text },
            context.signal,
          );
        } else if (step.kind === "type") {
          if (step.ref) {
            const focusRes = await this.callTool(
              computerId,
              "click",
              { target: step.ref },
              context.signal,
            );
            if (!focusRes.ok) {
              res = focusRes;
            } else {
              res = await this.callTool(computerId, "type", { text: step.text }, context.signal);
            }
          } else {
            res = await this.callTool(computerId, "type", { text: step.text }, context.signal);
          }
        } else {
          return {
            ok: false,
            completed,
            uncertain: false,
            url: this.lastUrlByComputer.get(computerId) ?? "",
            title: "",
            error: `Unsupported browser action step "${step.kind}" in MoliPanda.`,
          };
        }

        if (!res.ok) {
          const lastUrl = this.lastUrlByComputer.get(computerId) ?? "";
          logBrowserFailure(`browser_act.${step.kind}`, res.error, {
            status: res.status,
            url: lastUrl,
          });
          return {
            ok: false,
            completed,
            uncertain: res.status >= 500,
            url: lastUrl,
            title: "",
            error: res.error,
          };
        }
        completed += 1;
      }

      const snap = await this.fetchSnapshot(computerId, undefined, context.signal);
      const url = snap?.url || this.lastUrlByComputer.get(computerId) || "";
      this.lastUrlByComputer.set(computerId, url);
      return {
        ok: true,
        completed,
        url,
        title: snap?.title ?? "",
        ...(snap ? { tree: snap.tree, elements: snap.elements } : {}),
      };
    } catch (error) {
      context.signal.throwIfAborted();
      const lastUrl = this.lastUrlByComputer.get(computerId) ?? "";
      const detail = error instanceof Error ? error.message : String(error);
      logBrowserFailure("browser_act", detail, { url: lastUrl });
      return {
        ok: false,
        completed,
        uncertain: true,
        url: lastUrl,
        title: "",
        error: detail,
      };
    }
  }

  async stopSession(computer: ComputerRef, _context: AdapterContext): Promise<void> {
    if (computer.kind === "fake") return;
    const computerId = computer.id;
    const sessionId = this.sessionByComputer.get(computerId);
    this.sessionByComputer.delete(computerId);
    this.lastUrlByComputer.delete(computerId);
    if (!sessionId) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    try {
      const headers: Record<string, string> = { "Mcp-Session-Id": sessionId };
      if (this.mcpToken) headers.Authorization = `Bearer ${this.mcpToken}`;
      await this.fetchFn(`${this.baseUrl}/mcp`, {
        method: "DELETE",
        headers,
        signal: controller.signal,
      });
    } catch {
      // Best-effort cleanup; never throw during run teardown.
    } finally {
      clearTimeout(timer);
    }
  }

  private async ensureSession(computerId: string, signal: AbortSignal): Promise<string> {
    const existing = this.sessionByComputer.get(computerId);
    if (existing) return existing;

    const { status, sessionId, payload } = await this.postMcp(
      undefined,
      {
        jsonrpc: "2.0",
        id: this.nextRpcId++,
        method: "initialize",
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "rakazo", version: "1.0.0" },
        },
      },
      signal,
    );
    if (status < 200 || status >= 300 || !sessionId || payload?.error) {
      throw new Error(payload?.error?.message || `MoliPanda MCP initialize failed (${status})`);
    }
    this.sessionByComputer.set(computerId, sessionId);
    return sessionId;
  }

  private async callTool(
    computerId: string,
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    retried = false,
  ): Promise<{ ok: true; text: string } | { ok: false; status: number; error: string }> {
    const sessionId = await this.ensureSession(computerId, signal);
    const { status, payload } = await this.postMcp(
      sessionId,
      {
        jsonrpc: "2.0",
        id: this.nextRpcId++,
        method: "tools/call",
        params: { name, arguments: args },
      },
      signal,
    );
    if (status === 404 && !retried) {
      this.sessionByComputer.delete(computerId);
      return this.callTool(computerId, name, args, signal, true);
    }
    if (status < 200 || status >= 300) {
      return {
        ok: false,
        status,
        error: payload?.error?.message || `MoliPanda ${name} failed (${status})`,
      };
    }
    if (payload?.error) {
      return {
        ok: false,
        status,
        error: payload.error.message || `MoliPanda ${name} RPC error`,
      };
    }
    const text =
      payload?.result?.content
        ?.map((part) => (typeof part.text === "string" ? part.text : ""))
        .filter(Boolean)
        .join("\n") ?? "";
    if (payload?.result?.isError) {
      return {
        ok: false,
        status: 400,
        error: text || `MoliPanda ${name} returned an error`,
      };
    }
    return { ok: true, text };
  }

  private async fetchSnapshot(
    computerId: string,
    query: string | undefined,
    signal: AbortSignal,
  ): Promise<BrowserSnapshotResult | null> {
    const res = await this.callTool(computerId, "fast_page_data", { max_chars: 4000 }, signal);
    if (!res.ok) return null;

    let parsed: FastPageData | undefined;
    try {
      parsed = JSON.parse(res.text) as FastPageData;
    } catch {
      parsed = undefined;
    }

    const rawInteractive = parsed?.interactive_tree ?? res.text;
    const boundedText = parsed?.bounded_text ?? "";
    let elements = parseMolipandaTree(rawInteractive);
    let tree = boundedText ? `${rawInteractive}\n\n${boundedText}`.trim() : rawInteractive.trim();

    if (query?.trim()) {
      const needle = query.trim().toLowerCase();
      elements = elements.filter(
        (el) =>
          el.name.toLowerCase().includes(needle) ||
          el.role.toLowerCase().includes(needle) ||
          (el.value?.toLowerCase().includes(needle) ?? false),
      );
      tree = tree
        .split(/\r?\n/)
        .filter((line) => line.toLowerCase().includes(needle))
        .join("\n");
    }

    return {
      url:
        typeof parsed?.url === "string" && parsed.url
          ? parsed.url
          : (this.lastUrlByComputer.get(computerId) ?? ""),
      title: typeof parsed?.title === "string" ? parsed.title : "",
      tree,
      elements,
    };
  }

  private async postMcp(
    sessionId: string | undefined,
    body: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<{ status: number; sessionId?: string; payload?: McpJsonRpcResponse }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const onAbort = () => controller.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Accept: "application/json",
      };
      if (sessionId) headers["Mcp-Session-Id"] = sessionId;
      if (this.mcpToken) headers.Authorization = `Bearer ${this.mcpToken}`;

      const response = await this.fetchFn(`${this.baseUrl}/mcp`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const returnedSessionId = response.headers?.get("mcp-session-id") ?? undefined;
      const text = await response.text();
      let payload: McpJsonRpcResponse | undefined;
      if (text) {
        try {
          payload = JSON.parse(text) as McpJsonRpcResponse;
        } catch {
          payload = undefined;
        }
      }
      return { status: response.status, sessionId: returnedSessionId, payload };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }
}
