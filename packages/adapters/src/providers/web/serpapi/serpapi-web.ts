import { isAbortError, isTimeoutError, ResponseTooLargeError } from "@rakazo/core";
import { z } from "zod";
import type { JsonWebSearch, JsonWebSearchHit } from "../../../web/json-web-search.js";
import { WebHttpError } from "../../../web/web-ssrf.js";

const responseSchema = z.object({
  organic_results: z.array(z.unknown()).optional(),
  news_results: z.array(z.unknown()).optional(),
  search_metadata: z.object({ status: z.string().optional() }).optional(),
  error: z.string().optional(),
});
const hitSchema = z.object({
  link: z.string().max(8192),
  title: z.string().nullish(),
  snippet: z.string().nullish(),
  date: z.string().nullish(),
  iso_date: z.string().nullish(),
});
const newsGroup = z.object({ stories: z.array(z.unknown()) });

export const serpApiSearch: JsonWebSearch = async (query, maxResults, request) => {
  const key = process.env.SERPAPI_API_KEY?.trim();
  if (!key) throw new Error("SerpApi web search needs SERPAPI_API_KEY");
  const engine = process.env.SERPAPI_ENGINE?.trim() || "google";
  const url = new URL("https://serpapi.com/search");
  url.search = new URLSearchParams({
    engine,
    q: query,
    num: String(maxResults),
    source: "rakazo",
    api_key: key,
  }).toString();

  let payload: unknown;
  try {
    payload = await request(url);
  } catch (error) {
    // The transport can echo the credential-bearing URL in any part of the error.
    if (error instanceof WebHttpError) throw new WebHttpError(error.status, error.retryAfterMs);
    if (isTimeoutError(error)) throw new DOMException("Web search timed out", "TimeoutError");
    if (isAbortError(error)) throw new DOMException("Web search was aborted", "AbortError");
    if (error instanceof ResponseTooLargeError) {
      throw new ResponseTooLargeError("Web search response is too large");
    }
    if (error instanceof SyntaxError) throw new SyntaxError("Invalid web search response");
    throw new Error("Web search transport failed");
  }

  const result = responseSchema.safeParse(payload);
  if (!result.success) throw new Error("Invalid SerpApi search response");
  const {
    organic_results: organic,
    news_results: news,
    search_metadata: metadata,
    error,
  } = result.data;
  // SerpApi can include an `error` string on a successful search with no results.
  if (error && metadata?.status !== "Success") throw new Error("SerpApi search failed");

  const hits: JsonWebSearchHit[] = [];
  const addHit = (value: unknown) => {
    const hit = hitSchema.safeParse(value).data;
    if (hit) {
      hits.push({
        url: hit.link,
        title: hit.title,
        snippet: hit.snippet,
        published: hit.iso_date ?? hit.date,
      });
    }
  };
  if (engine === "google_news" && news) {
    for (const item of news) {
      const group = newsGroup.safeParse(item).data;
      if (group) {
        for (const story of group.stories) addHit(story);
      } else {
        addHit(item);
      }
    }
  } else if (organic) {
    for (const item of organic) addHit(item);
  }
  return hits;
};
