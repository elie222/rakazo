import type {
  AdapterContext,
  WebFetchRequest,
  WebFetchResult,
  WebProvider,
  WebSearchHit,
  WebSearchRequest,
} from "@rakazo/adapter-kit";
import { parseRetryAfter, redactSecrets, sliceWellFormed } from "@rakazo/core";
import { z } from "zod";
import { combineSignals } from "../../../integrations/connector-safety.js";
import { webProviderBusy } from "../../../web/web-fetch-fallback.js";
import {
  clampMaxChars,
  clampMaxResults,
  clampOffset,
  pageWindow,
} from "../../../web/web-limits.js";
import type { ResolveHostname } from "../../../web/web-ssrf.js";
import {
  assertSafeWebUrl,
  decodeWebText,
  fetchSafeHttpRequest,
  isBlockedHostname,
} from "../../../web/web-ssrf.js";

const SEARCH_ENDPOINT = "https://cloud-iqs.aliyuncs.com/search/unified";
const READPAGE_BASIC_ENDPOINT = "https://cloud-iqs.aliyuncs.com/readpage/basic";
const READPAGE_SCRAPE_ENDPOINT = "https://cloud-iqs.aliyuncs.com/readpage/scrape";
const USER_AGENT = "Rakazo/0.1 (+https://github.com/elie222/rakazo; web tools)";
const MAX_QUERY_CHARS = 500;
const MAX_LINK_CHARS = 8_192;
const MAX_TITLE_CHARS = 1_000;
const MAX_SNIPPET_CHARS = 8_000;
const MAX_ERROR_DETAIL_CHARS = 500;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

type CleverSeeEngineType =
  | "CNLiteBasic"
  | "CNAuto"
  | "Generic"
  | "GenericAdvanced"
  | "GlobalBasic"
  | "GlobalAdvanced";

type CleverSeeReadpageMode = "basic" | "scrape";

const ENGINE_TYPES = new Map<string, CleverSeeEngineType>([
  ["cnlitebasic", "CNLiteBasic"],
  ["cnauto", "CNAuto"],
  ["generic", "Generic"],
  ["genericadvanced", "GenericAdvanced"],
  ["globalbasic", "GlobalBasic"],
  ["globaladvanced", "GlobalAdvanced"],
]);

const searchItemSchema = z.object({
  title: z.string().nullable().optional(),
  link: z.string(),
  snippet: z.string().nullable().optional(),
  summary: z.string().nullable().optional(),
  mainText: z.string().nullable().optional(),
});

const searchResponseSchema = z.object({
  pageItems: z.array(searchItemSchema).nullable().optional(),
});

const readpageResponseSchema = z.object({
  data: z
    .object({
      statusCode: z.number().nullable().optional(),
      errorMessage: z.string().nullable().optional(),
      markdown: z.string().nullable().optional(),
      text: z.string().nullable().optional(),
      metadata: z
        .object({
          title: z.string().nullable().optional(),
          url: z.string().nullable().optional(),
          redirectedUrl: z.string().nullable().optional(),
        })
        .nullable()
        .optional(),
    })
    .nullable()
    .optional(),
});

const errorEnvelopeSchema = z.object({
  message: z.string().nullable().optional(),
  error: z
    .union([z.string(), z.object({ message: z.string().nullable().optional() })])
    .nullable()
    .optional(),
});

export type CleverSeeWebOptions = {
  fetch?: typeof globalThis.fetch;
  resolveHostname?: ResolveHostname;
  searchTimeoutMs?: number;
  fetchTimeoutMs?: number;
  maxResponseBytes?: number;
  userAgent?: string;
  apiKey?: string;
  engineType?: CleverSeeEngineType;
  readpageMode?: CleverSeeReadpageMode;
};

/** Optional HTTP backend for builtin web_search / web_fetch via Aliyun CleverSee (IQS). */
export class CleverSeeWebProvider implements WebProvider {
  private readonly apiKey: string;
  private readonly engineType: CleverSeeEngineType;
  private readonly readpageMode: CleverSeeReadpageMode;
  private readonly searchTimeoutMs: number;
  private readonly fetchTimeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly userAgent: string;

  constructor(private readonly options: CleverSeeWebOptions = {}) {
    this.apiKey = (options.apiKey ?? process.env.CLEVERSEE_API_KEY ?? "").trim();
    this.engineType = resolveEngineType(options.engineType ?? process.env.CLEVERSEE_ENGINE_TYPE);
    this.readpageMode = resolveReadpageMode(
      options.readpageMode ?? process.env.CLEVERSEE_READPAGE_MODE,
    );
    this.searchTimeoutMs = options.searchTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchTimeoutMs = options.fetchTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.userAgent = options.userAgent ?? USER_AGENT;
  }

  describe() {
    return {
      id: "cleversee",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: {
        search: true,
        fetch: true,
        keyless: false,
        native: false,
        readability: true,
      },
    };
  }

  async search(request: WebSearchRequest, context: AdapterContext): Promise<WebSearchHit[]> {
    const query = request.query.trim();
    if (!query) throw new Error("query is required");
    const boundedQuery = sliceWellFormed(query, MAX_QUERY_CHARS);
    const maxResults = clampMaxResults(request.maxResults);
    const parentSignal = combineSignals(request.signal, context.signal);
    const payload =
      this.engineType === "GlobalAdvanced"
        ? {
            query: boundedQuery,
            engineType: this.engineType,
          }
        : {
            query: boundedQuery,
            engineType: this.engineType,
            contents: {
              mainText: false,
              markdownText: false,
              summary: false,
              rerankScore: true,
            },
            advancedParams: {
              numResults: String(maxResults),
            },
          };
    const response = await this.postJson(
      SEARCH_ENDPOINT,
      payload,
      parentSignal,
      this.searchTimeoutMs,
      searchResponseSchema,
    );
    const items = response.pageItems ?? [];
    const hits: WebSearchHit[] = [];
    for (const item of items) {
      const url = publicPageUrl(item.link);
      if (!url) continue;
      hits.push({
        url,
        title: item.title?.trim().slice(0, MAX_TITLE_CHARS) || url,
        snippet: (
          item.summary?.trim() ||
          item.snippet?.trim() ||
          item.mainText?.trim() ||
          ""
        ).slice(0, MAX_SNIPPET_CHARS),
      });
      if (hits.length >= maxResults) break;
    }
    return hits;
  }

  async fetch(request: WebFetchRequest, context: AdapterContext): Promise<WebFetchResult> {
    const maxChars = clampMaxChars(request.maxChars);
    const offset = clampOffset(request.offset);
    const parentSignal = combineSignals(request.signal, context.signal);
    parentSignal.throwIfAborted();
    this.requireApiKey();
    const deadlineSignal = combineSignals(parentSignal, AbortSignal.timeout(this.fetchTimeoutMs));
    // Validate before disclosing the requested URL to the remote extraction service.
    const url = await assertSafeWebUrl(request.url, this.options.resolveHostname, deadlineSignal);
    const endpoint =
      this.readpageMode === "scrape" ? READPAGE_SCRAPE_ENDPOINT : READPAGE_BASIC_ENDPOINT;
    const response = await this.postJson(
      endpoint,
      { url: url.href, formats: ["markdown"], maxAge: 0 },
      deadlineSignal,
      this.fetchTimeoutMs,
      readpageResponseSchema,
    );
    const data = response.data;
    if (!data) throw new Error("Invalid CleverSee response");
    if (data.errorMessage?.trim()) {
      const detail = this.redact(data.errorMessage.trim()).slice(0, MAX_ERROR_DETAIL_CHARS);
      throw new Error(`CleverSee page fetch failed: ${detail}`);
    }
    if (typeof data.statusCode === "number" && data.statusCode >= 400) {
      throw new Error(`CleverSee page fetch failed: HTTP ${data.statusCode}`);
    }
    const content =
      data.markdown && /\S/.test(data.markdown)
        ? data.markdown
        : data.text && /\S/.test(data.text)
          ? data.text
          : "";
    if (!content) {
      throw new Error("CleverSee returned empty page content");
    }
    const rawPageUrl = data.metadata?.redirectedUrl?.trim() || data.metadata?.url?.trim();
    const pageUrl = rawPageUrl ? publicPageUrl(rawPageUrl) : url.href;
    if (!pageUrl) throw new Error("CleverSee returned an invalid page URL");
    return {
      url: pageUrl,
      title: data.metadata?.title?.trim().slice(0, MAX_TITLE_CHARS) || pageUrl,
      ...pageWindow(content.slice(offset), maxChars, offset),
    };
  }

  private requireApiKey(): string {
    if (!this.apiKey) {
      throw new Error("CLEVERSEE_API_KEY is not configured");
    }
    return this.apiKey;
  }

  private async postJson<T>(
    endpoint: string,
    payload: Record<string, unknown>,
    parentSignal: AbortSignal,
    timeoutMs: number,
    schema: z.ZodType<T>,
  ): Promise<T> {
    parentSignal.throwIfAborted();
    const apiKey = this.requireApiKey();
    const response = await fetchSafeHttpRequest(
      endpoint,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(payload),
      },
      {
        fetch: this.options.fetch,
        resolveHostname: this.options.resolveHostname,
        signal: parentSignal,
        timeoutMs,
        maxBytes: this.maxResponseBytes,
        userAgent: this.userAgent,
      },
    );
    if (response.status >= 300 && response.status < 400) {
      throw new Error(`CleverSee request was redirected (HTTP ${response.status})`);
    }
    if (response.status < 200 || response.status >= 300) {
      const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
      const busy = webProviderBusy(response.status, { retryAfterMs });
      if (busy) throw busy;
      const bodyText = decodeWebText(response.body, response.headers.get("content-type"));
      const detail = this.extractErrorDetail(bodyText);
      throw new Error(
        detail
          ? `CleverSee request failed: HTTP ${response.status} (${detail})`
          : `CleverSee request failed: HTTP ${response.status}`,
      );
    }
    if (response.truncated) {
      throw new Error("CleverSee response exceeded maximum size");
    }
    const bodyText = decodeWebText(response.body, response.headers.get("content-type"));
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(bodyText);
    } catch {
      throw new Error("Invalid CleverSee response");
    }
    const parsed = schema.safeParse(parsedJson);
    if (!parsed.success) throw new Error("Invalid CleverSee response");
    return parsed.data;
  }

  private extractErrorDetail(bodyText: string): string {
    const trimmed = bodyText.trim();
    if (!trimmed) return "";
    try {
      const envelope = errorEnvelopeSchema.safeParse(JSON.parse(trimmed));
      if (envelope.success) {
        const message =
          envelope.data.message?.trim() ||
          (typeof envelope.data.error === "string"
            ? envelope.data.error.trim()
            : envelope.data.error?.message?.trim()) ||
          "";
        if (message) return this.redact(message).slice(0, MAX_ERROR_DETAIL_CHARS);
      }
    } catch {
      // Non-JSON error bodies fall through to bounded plain text.
    }
    return this.redact(trimmed.replace(/\s+/g, " ")).slice(0, MAX_ERROR_DETAIL_CHARS);
  }

  private redact(text: string): string {
    return this.apiKey ? redactSecrets(text, [this.apiKey]) : text;
  }
}

function resolveEngineType(raw: string | undefined): CleverSeeEngineType {
  const normalized = raw?.trim().toLowerCase();
  if (!normalized) return "CNLiteBasic";
  const resolved = ENGINE_TYPES.get(normalized);
  if (!resolved) {
    throw new Error(`Unknown CLEVERSEE_ENGINE_TYPE "${raw?.trim()}"`);
  }
  return resolved;
}

function resolveReadpageMode(raw: string | undefined): CleverSeeReadpageMode {
  const normalized = raw?.trim().toLowerCase();
  if (!normalized || normalized === "basic") return "basic";
  if (normalized === "scrape") return "scrape";
  throw new Error(`Unknown CLEVERSEE_READPAGE_MODE "${raw?.trim()}"`);
}

/** Keep citations public HTTP(S) URLs without embedded credentials or blocked/private hosts. */
function publicPageUrl(value: string): string | undefined {
  if (value.length > MAX_LINK_CHARS) return undefined;
  try {
    const url = new URL(value);
    if (
      (url.protocol === "http:" || url.protocol === "https:") &&
      !url.username &&
      !url.password &&
      !isBlockedHostname(url.hostname)
    )
      return url.href;
  } catch {
    /* Malformed provider URLs are not usable citations. */
  }
  return undefined;
}
