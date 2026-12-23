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
  return result.data.results.map((hit) => ({
    ...hit,
    snippet: hit.content,
    published: hit.publishedDate,
  }));
};
