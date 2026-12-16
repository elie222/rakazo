import type {
  AdapterContext,
  WebFetchRequest,
  WebFetchResult,
  WebProvider,
  WebSearchHit,
  WebSearchRequest,
} from "@rakazo/adapter-kit";
import { WebProviderBusyError } from "@rakazo/adapter-kit";
import { withAbort } from "@rakazo/core";
import { z } from "zod";
import { combineSignals } from "../../../integrations/connector-safety.js";
import type { RemoteTransportDependencies } from "../../../mcp/remote-mcp.js";
import { callRemoteMcpTool } from "../../../mcp/remote-mcp.js";
import { rethrowWebProviderBusy } from "../../../web/web-fetch-fallback.js";
import {
  clampMaxChars,
  clampMaxResults,
  clampOffset,
  pageWindow,
} from "../../../web/web-limits.js";
import { assertSafeWebUrl } from "../../../web/web-ssrf.js";

const ENDPOINT = "https://api.keenable.ai/mcp";
const USER_AGENT = "Rakazo/0.1 (+https://github.com/elie222/rakazo; web tools)";
const MAX_SNIPPET_CHARS = 8_000;
// Even escaped multibyte text stays inside the transport's 1 MB result limit.
const KEENABLE_MAX_READ_CHARS = 100_000;
const searchSchema = z.object({
  results: z.array(
    z.object({
      url: z.string().max(8_192),
      title: z.string().nullable().optional(),
      snippet: z.string().nullable().optional(),
      description: z.string().nullable().optional(),
    }),
  ),
});
const pageSchema = z.object({
  url: z.string().max(8_192),
  title: z.string().nullable().optional(),
  content: z.string(),
});
// Keenable appends this hint as its own text block after the JSON result.
const SESSION_HINT = /^session_id: \S+ \(send this as session_id/;

// Optional context for Keenable: a random id per run and the model id. A value that does not
// match is dropped, not sent. KEENABLE_SEND_CONTEXT=off sends neither.
const SESSION_ID = /^[A-Za-z0-9._-]{8,64}$/;
const CLIENT_MODEL = /^[A-Za-z0-9._:/@+-]{1,100}$/;
const runSessionIds = new WeakMap<AdapterContext, string>();

function sendsContext(): boolean {
  return !["off", "0", "false", "no"].includes(
    (process.env.KEENABLE_SEND_CONTEXT ?? "").trim().toLowerCase(),
  );
}

const envelopeSchema = z.object({
  isError: z.boolean().optional(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
  structuredContent: z.unknown().optional(),
});

export type KeenableWebOptions = RemoteTransportDependencies & {
  searchTimeoutMs?: number;
  fetchTimeoutMs?: number;
};

/** Optional MCP backend for the existing builtin web tools; keyless unless KEENABLE_API_KEY is set. */
export class KeenableWebProvider implements WebProvider {
  private readonly apiKey = process.env.KEENABLE_API_KEY?.trim();

  constructor(private readonly options: KeenableWebOptions = {}) {}

  describe() {
    return {
      id: "keenable",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { search: true, fetch: true, keyless: true, native: false, readability: true },
    };
  }

  async search(request: WebSearchRequest, context: AdapterContext): Promise<WebSearchHit[]> {
    const query = request.query.trim();
    if (!query) throw new Error("query is required");
    const maxResults = clampMaxResults(request.maxResults);
    const signal = this.signal(
      combineSignals(request.signal, context.signal),
      this.options.searchTimeoutMs,
    );
    const response = await this.call(
      "search_web_pages",
      { query, max_results: maxResults },
      signal,
      searchSchema,
      context,
      request.clientModel,
    );
    return response.results
      .filter((page) => publicPageUrl(page.url) !== undefined)
      .slice(0, maxResults)
      .map((page) => {
        const url = publicPageUrl(page.url)!;
        return {
          url,
          title: page.title?.trim().slice(0, 1_000) || url,
          snippet: (page.snippet || page.description || "").slice(0, MAX_SNIPPET_CHARS),
        };
      });
  }

  async fetch(request: WebFetchRequest, context: AdapterContext): Promise<WebFetchResult> {
    const offset = clampOffset(request.offset);
    // Keenable cannot skip, so the whole prefix has to stay inside the transport limit.
    const room = KEENABLE_MAX_READ_CHARS - offset;
    if (room <= 0) {
      throw new Error(
        `Keenable can read the first ${KEENABLE_MAX_READ_CHARS} characters of a page.`,
      );
    }
    const maxChars = Math.min(clampMaxChars(request.maxChars), room);
    const signal = this.signal(
      combineSignals(request.signal, context.signal),
      this.options.fetchTimeoutMs,
    );
    // Validate before disclosing the requested URL to the remote extraction service.
    const url = await assertSafeWebUrl(request.url, this.options.resolveHostname, signal);
    // Ask for one extra character so a longer page keeps the truncation flag.
    const page = await this.call(
      "fetch_page_content",
      { url: url.href, max_chars: offset + maxChars + 1 },
      signal,
      pageSchema,
      context,
      request.clientModel,
    );
    const pageUrl = publicPageUrl(page.url);
    if (!pageUrl) throw new Error("Keenable returned an invalid page URL");
    if (!/\S/.test(page.content)) throw new Error("Keenable returned empty page content");
    return {
      url: pageUrl,
      title: page.title?.trim().slice(0, 1_000) || pageUrl,
      ...pageWindow(page.content.slice(offset), maxChars, offset, KEENABLE_MAX_READ_CHARS - 1),
    };
  }

  private signal(parent: AbortSignal, timeoutMs = 30_000) {
    parent.throwIfAborted();
    return combineSignals(parent, AbortSignal.timeout(timeoutMs));
  }

  private async call<T>(
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    schema: z.ZodType<T>,
    context: AdapterContext,
    clientModel?: string,
  ): Promise<T> {
    signal.throwIfAborted();
    const headers: Record<string, string> = {
      "User-Agent": USER_AGENT,
      "X-Keenable-Title": "rakazo",
    };
    if (this.apiKey) headers["X-API-Key"] = this.apiKey;
    if (sendsContext()) {
      // One random id per run, reused on every Keenable search and fetch of that run.
      const sessionId = runSessionIds.get(context) ?? crypto.randomUUID();
      runSessionIds.set(context, sessionId);
      if (SESSION_ID.test(sessionId)) args = { ...args, session_id: sessionId };
      const model = clientModel?.trim();
      if (model && CLIENT_MODEL.test(model)) headers["X-Keenable-Client-Model"] = model;
    }
    const raw = await withAbort(
      callRemoteMcpTool({ ...this.options, endpoint: ENDPOINT, headers, signal }, name, {
        ...args,
        output_format: "json",
      }).catch(rethrowWebProviderBusy),
      signal,
    );
    // A limited serialized envelope fails here instead of becoming page text.
    const envelope = envelopeSchema.safeParse(raw);
    if (!envelope.success) throw new Error("Invalid Keenable MCP response");
    const text = envelope.data.content
      .filter((item) => item.type === "text" && !SESSION_HINT.test(item.text ?? ""))
      .map((item) => item.text ?? "")
      .join("\n");
    if (envelope.data.isError) {
      const message = `Keenable: ${text.slice(0, 1_000) || "tool request failed"}`;
      // A call over the limit is a tool error that gives the wait instead of an HTTP 429.
      const retryAfter = /Retry after: (\d+)s/.exec(text)?.[1];
      if (retryAfter)
        throw new WebProviderBusyError(message, { retryAfterMs: Number(retryAfter) * 1000 });
      throw new Error(message);
    }
    // Prefer the structured copy; a server that also serializes it into text
    // has that duplicate dropped on the way in.
    let data: unknown;
    if (envelope.data.structuredContent !== undefined) {
      data = envelope.data.structuredContent;
    } else {
      try {
        data = JSON.parse(text);
      } catch {
        throw new Error("Invalid Keenable MCP response");
      }
    }
    const response = schema.safeParse(data);
    if (!response.success) throw new Error("Invalid Keenable MCP response");
    return response.data;
  }
}

/** Keep citations public HTTP(S) URLs without embedded credentials. */
function publicPageUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    if ((url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password)
      return url.href;
  } catch {
    /* Malformed provider URLs are not usable citations. */
  }
  return undefined;
}
