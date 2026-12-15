import { z } from "zod";
import type { JsonWebSearch } from "../../../web/json-web-search.js";

const responseSchema = z.union([
  z.object({
    organic_results: z.array(
      z.object({
        link: z.string().max(8192),
        title: z.string().nullish(),
        snippet: z.string().nullish(),
      }),
    ),
    error: z.never().optional(),
  }),
  // A query with no hits answers HTTP 200 with this `error` and no `organic_results`.
  z.object({ error: z.literal("Google didn't return any results.") }),
  // A page with only other blocks (AI overview, images) is a successful answer with neither field.
  // Any other answer without results is a failure, not an empty search.
  z.object({
    search_metadata: z.object({ status: z.literal("Success") }),
    organic_results: z.never().optional(),
    error: z.never().optional(),
  }),
]);

export const searchapiSearch: JsonWebSearch = async (query, _maxResults, request) => {
  const key = process.env.WEB_SEARCH_API_KEY?.trim();
  if (!key) throw new Error("SearchApi web search needs WEB_SEARCH_API_KEY");
  // No `num`: Google phased it out, and with it a page can hold fewer organic results than asked.
  const endpoint = new URL("https://www.searchapi.io/api/v1/search");
  endpoint.searchParams.set("engine", "google");
  endpoint.searchParams.set("q", query);
  const result = responseSchema.safeParse(
    await request(endpoint, { headers: { Authorization: `Bearer ${key}` } }),
  );
  if (!result.success) throw new Error("Invalid SearchApi search response");
  const hits = ("organic_results" in result.data && result.data.organic_results) || [];
  return hits.map(({ link, ...hit }) => ({ ...hit, url: link }));
};
