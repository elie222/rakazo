import { WebProviderBusyError } from "@rakazo/adapter-kit";
import { z } from "zod";
import type { JsonWebSearch } from "../../../web/json-web-search.js";
import { searchResultSource } from "../../../web/json-web-search.js";

const responseSchema = z.object({
  results: z.array(
    searchResultSource.extend({
      content: z.string().nullish(),
      publishedDate: z.unknown().optional(),
    }),
  ),
  unresponsive_engines: z.array(z.unknown()).nullish(),
});

export const searxngSearch: JsonWebSearch = async (query, _maxResults, request) => {
  const endpoint = URL.parse(process.env.WEB_SEARCH_URL?.trim() ?? "");
  if (
    !endpoint ||
    (endpoint.protocol !== "http:" && endpoint.protocol !== "https:") ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  ) {
    throw new Error("SearXNG web search needs a valid WEB_SEARCH_URL");
  }
  endpoint.searchParams.set("q", query);
  endpoint.searchParams.set("format", "json");
  const result = responseSchema.safeParse(await request(endpoint));
  if (!result.success) throw new Error("Invalid SearXNG search response");
  const { results, unresponsive_engines: failedEngines } = result.data;
  // SearXNG answers 200 with no results when its engines are blocked or time out.
  if (!results.length && failedEngines?.length) {
    throw new WebProviderBusyError("The web search service is unavailable. Try again later.");
  }
  return results.map((hit) => ({
    ...hit,
    snippet: hit.content,
    published: hit.publishedDate,
  }));
};
