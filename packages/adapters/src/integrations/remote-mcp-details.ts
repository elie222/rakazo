import { isRecord } from "@rakazo/core";
import { registrableDomain } from "@rakazo/core/egress";
import { bestEffort } from "@rakazo/logging";
import type { ResolveHostname } from "../network/network-address.js";
import { fetchSafeHttpRequest, fetchSafeWebText } from "../web/web-ssrf.js";

type RemoteMcpTool = {
  name: string;
  description: string;
  readOnly: boolean;
};

export type RemoteMcpDetails = {
  name: string | null;
  description: string | null;
  website: string | null;
  logo: string | null;
  tools?: RemoteMcpTool[];
};

type Options = {
  signal?: AbortSignal;
  fetch?: typeof globalThis.fetch;
  resolveHostname?: ResolveHostname;
  /** Also read public tools via `tools/list` or `/.well-known/mcp/server-card.json`. */
  includeTools?: boolean;
};

const PAGE_MAX_BYTES = 256 * 1024;
const JSON_MAX_BYTES = 64 * 1024;
const MAX_PUBLIC_TOOLS = 100;
const MAX_TOOL_DESCRIPTION_CHARS = 300;
const TIMEOUT_MS = 4_000;
const MCP_NAME_SUFFIX = /\s+(?:remote\s+)?mcp(?:\s+server)?(?:\s*\([^)]*\))?$/i;

/** The URL answered neither like an MCP server nor like one asking for sign-in. */
export class NotRemoteMcpServerError extends Error {
  constructor() {
    super("This URL is not an MCP server");
    this.name = "NotRemoteMcpServerError";
  }
}

/**
 * What a listing can say about a remote MCP server without signing in to it. A server that
 * answers `initialize` names itself; one that wants OAuth first only names itself in its public
 * resource metadata. The product's homepage, on the endpoint's registrable domain, fills the rest.
 */
export async function readRemoteMcpDetails(
  endpoint: string,
  options: Options = {},
): Promise<RemoteMcpDetails> {
  const fetchOptions = {
    fetch: options.fetch,
    resolveHostname: options.resolveHostname,
    signal: options.signal,
    timeoutMs: TIMEOUT_MS,
  };
  const [server, site] = await Promise.all([
    readServer(endpoint, fetchOptions, options.includeTools ?? false),
    bestEffort("read MCP server's homepage", readSite(endpoint, fetchOptions)),
  ]);
  const name = server.title ?? server.name ?? site?.name ?? null;
  return {
    name: name?.replace(MCP_NAME_SUFFIX, "").trim() || name,
    description: server.description ?? site?.description ?? null,
    website: server.website ?? site?.website ?? null,
    logo: server.logo ?? site?.logo ?? null,
    ...(server.tools?.length ? { tools: server.tools } : {}),
  };
}

type ServerDetails = {
  title?: string;
  name?: string;
  description?: string;
  website?: string;
  logo?: string;
  tools?: RemoteMcpTool[];
};

async function readServer(
  endpoint: string,
  options: Parameters<typeof fetchSafeHttpRequest>[2],
  includeTools: boolean,
): Promise<ServerDetails> {
  const response = await fetchSafeHttpRequest(
    endpoint,
    {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "Rakazo", version: "1" },
        },
      }),
    },
    { ...options, maxBytes: JSON_MAX_BYTES },
  );
  if (response.status === 401) {
    const [metadata, cardTools] = await Promise.all([
      readResourceMetadata(endpoint, response.headers.get("www-authenticate"), options),
      includeTools
        ? bestEffort("read MCP server card", readServerCardTools(endpoint, options))
        : undefined,
    ]);
    return { ...metadata, ...(cardTools?.length ? { tools: cardTools } : {}) };
  }
  const initResult = response.status === 200 ? initializeResult(response) : undefined;
  const info = initResult && isRecord(initResult.serverInfo) ? initResult.serverInfo : undefined;
  if (!info) throw new NotRemoteMcpServerError();
  const icon = Array.isArray(info.icons)
    ? info.icons.find((icon) => isRecord(icon) && httpsUrl(icon.src))
    : undefined;
  let tools: RemoteMcpTool[] | undefined;
  if (includeTools) {
    const sessionId = response.headers.get("mcp-session-id");
    const protocolVersion = text(initResult?.protocolVersion);
    const listedTools = await bestEffort(
      "list public MCP tools",
      readPublicTools(endpoint, sessionId, protocolVersion, options),
    );
    tools = listedTools?.length
      ? listedTools
      : await bestEffort("read MCP server card", readServerCardTools(endpoint, options));
  }
  return {
    title: text(info.title),
    name: text(info.name),
    description: text(info.description),
    website: httpsUrl(info.websiteUrl),
    logo: isRecord(icon) ? httpsUrl(icon.src) : undefined,
    ...(tools?.length ? { tools } : {}),
  };
}

function parseJsonRpcResponse(response: { headers: Headers; body: Uint8Array }): unknown {
  const body = new TextDecoder().decode(response.body);
  if (!response.headers.get("content-type")?.toLowerCase().includes("text/event-stream")) {
    try {
      return JSON.parse(body);
    } catch {
      return undefined;
    }
  }
  for (const block of body.replace(/\r\n?/g, "\n").split("\n\n")) {
    const data = block
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(line.startsWith("data: ") ? 6 : 5))
      .join("\n")
      .trim();
    if (!data) continue;
    try {
      const parsed = JSON.parse(data);
      if (isRecord(parsed) && ("result" in parsed || "error" in parsed)) return parsed;
    } catch {
      // Skip non-JSON or unrelated SSE frames.
    }
  }
  return undefined;
}

function initializeResult(response: { headers: Headers; body: Uint8Array }) {
  const message = parseJsonRpcResponse(response);
  if (isRecord(message) && isRecord(message.result)) {
    return message.result;
  }
}

function sanitizeJsonText(value: string, maxCodePoints: number): string {
  return [...value.replaceAll("\0", "").trim()].slice(0, maxCodePoints).join("");
}

/**
 * Like `sanitizeJsonText`, but a long description ends at a word boundary with `…`, and the
 * result, ellipsis included, stays within `maxCodePoints` code points.
 */
export function truncateListingDescription(value: string, maxCodePoints: number): string {
  const cleaned = value.replaceAll("\0", "").trim();
  const chars = [...cleaned];
  if (chars.length <= maxCodePoints) return cleaned;
  const head = chars.slice(0, Math.max(0, maxCodePoints - 1));
  // A cut that lands right before whitespace already ends on a whole word.
  const endsWord = /\s/u.test(chars[head.length] ?? "");
  const lastSpace = head.findLastIndex((char) => /\s/u.test(char));
  const kept = endsWord || lastSpace < 0 ? head : head.slice(0, lastSpace);
  return `${kept.join("").replace(/[\s,;:\-–—]+$/u, "")}…`;
}

function parsePublicTools(raw: unknown): RemoteMcpTool[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const tools: RemoteMcpTool[] = [];
  for (const item of raw) {
    if (tools.length >= MAX_PUBLIC_TOOLS) break;
    if (!isRecord(item)) continue;
    const rawName = text(item.name);
    const name = rawName ? sanitizeJsonText(rawName, 120) : "";
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const description = truncateListingDescription(
      text(item.description) ?? "",
      MAX_TOOL_DESCRIPTION_CHARS,
    );
    const readOnly = isRecord(item.annotations) && item.annotations.readOnlyHint === true;
    tools.push({ name, description, readOnly });
  }
  return tools;
}

async function readPublicTools(
  endpoint: string,
  sessionId: string | null,
  protocolVersion: string | undefined,
  options: Parameters<typeof fetchSafeHttpRequest>[2],
): Promise<RemoteMcpTool[]> {
  const headers: Record<string, string> = {
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    ...(protocolVersion ? { "mcp-protocol-version": protocolVersion } : {}),
  };
  // Stateful MCP servers require `notifications/initialized` before answering `tools/list`.
  await bestEffort(
    "send MCP initialized notification",
    fetchSafeHttpRequest(
      endpoint,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      },
      { ...options, maxBytes: JSON_MAX_BYTES },
    ),
  );
  const response = await fetchSafeHttpRequest(
    endpoint,
    {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    },
    { ...options, maxBytes: PAGE_MAX_BYTES },
  );
  if (response.status !== 200) return [];
  const message = parseJsonRpcResponse(response);
  if (!isRecord(message) || !isRecord(message.result)) return [];
  return parsePublicTools(message.result.tools);
}

async function readServerCardTools(
  endpoint: string,
  options: Parameters<typeof fetchSafeWebText>[1],
): Promise<RemoteMcpTool[]> {
  const cardUrl = `${new URL(endpoint).origin}/.well-known/mcp/server-card.json`;
  const response = await fetchSafeWebText(cardUrl, {
    ...options,
    maxBytes: PAGE_MAX_BYTES,
    headers: { accept: "application/json" },
  });
  const card: unknown = JSON.parse(response.body);
  return isRecord(card) ? parsePublicTools(card.tools) : [];
}

async function readResourceMetadata(
  endpoint: string,
  challenge: string | null,
  options: Parameters<typeof fetchSafeHttpRequest>[2],
): Promise<ServerDetails> {
  const url = new URL(endpoint);
  const metadataUrl =
    /resource_metadata="([^"]+)"/.exec(challenge ?? "")?.[1] ??
    `${url.origin}/.well-known/oauth-protected-resource${url.pathname.replace(/\/$/, "")}`;
  try {
    const response = await fetchSafeWebText(new URL(metadataUrl, endpoint).href, {
      ...options,
      maxBytes: JSON_MAX_BYTES,
      headers: { accept: "application/json" },
    });
    const metadata: unknown = JSON.parse(response.body);
    if (!isRecord(metadata)) return {};
    return {
      name: text(metadata.resource_name),
      website: httpsUrl(metadata.resource_documentation),
    };
  } catch {
    return {};
  }
}

async function readSite(
  endpoint: string,
  options: Parameters<typeof fetchSafeWebText>[1],
): Promise<RemoteMcpDetails | null> {
  const site = registrableDomain(new URL(endpoint).hostname);
  if (!site) return null;
  const page = await fetchSafeWebText(`https://${site}/`, {
    ...options,
    maxBytes: PAGE_MAX_BYTES,
    truncate: true,
    maxRedirects: 3,
  });
  const { JSDOM } = await import("jsdom");
  const document = JSDOM.fragment(page.body);
  const meta = (key: string) =>
    text(
      document
        .querySelector(`meta[property="${key}"], meta[name="${key}"]`)
        ?.getAttribute("content"),
    );
  const title = text(document.querySelector("title")?.textContent);
  return {
    name: meta("og:site_name") ?? title?.split(/\s+[|·–—-]\s+|:\s/)[0] ?? null,
    description: meta("og:description") ?? meta("description") ?? null,
    website: `${new URL(page.url).origin}/`,
    logo: siteIcon(document, page.url) ?? null,
  };
}

/** The largest declared icon, since listings show it bigger than a browser tab does. */
function siteIcon(document: DocumentFragment, pageUrl: string): string | undefined {
  let best: { url: string; size: number } | undefined;
  for (const link of document.querySelectorAll("link[rel][href]")) {
    const rel = link.getAttribute("rel")!.toLowerCase().split(/\s+/);
    const touch = rel.includes("apple-touch-icon") || rel.includes("apple-touch-icon-precomposed");
    if (!touch && !rel.includes("icon")) continue;
    let url: string | undefined;
    try {
      url = httpsUrl(new URL(link.getAttribute("href")!, pageUrl).href);
    } catch {
      continue;
    }
    if (!url) continue;
    const declared = Number(/(\d+)x\d+/.exec(link.getAttribute("sizes") ?? "")?.[1]);
    const size = declared || (touch ? 180 : link.getAttribute("type")?.includes("svg") ? 512 : 16);
    if (!best || size > best.size) best = { url, size };
  }
  return best?.url;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function httpsUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url.href : undefined;
  } catch {
    return undefined;
  }
}
