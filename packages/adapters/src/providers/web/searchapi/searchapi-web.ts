import { z } from "zod";
import type { JsonWebSearch } from "../../../web/json-web-search.js";

// A query with no hits answers HTTP 200 with an `error` message and no `organic_results`.
const responseSchema = z.object({
  organic_results: z
    .array(
      z.object({
        link: z.string().max(8192),
        title: z.string().nullish(),
        snippet: z.string().nullish(),
      }),
    )
    .nullish(),
});

export const searchapiSearch: JsonWebSearch = async (query, maxResults, request) => {
  const key = process.env.WEB_SEARCH_API_KEY?.trim();
  if (!key) throw new Error("SearchApi web search needs WEB_SEARCH_API_KEY");
  const endpoint = new URL("https://www.searchapi.io/api/v1/search");
  endpoint.searchParams.set("engine", "google");
  endpoint.searchParams.set("q", query);
  endpoint.searchParams.set("num", String(maxResults));
  const result = responseSchema.safeParse(
    await request(endpoint, { headers: { Authorization: `Bearer ${key}` } }),
  );
  if (!result.success) throw new Error("Invalid SearchApi search response");
  return (result.data.organic_results ?? []).map(({ link, ...hit }) => ({ ...hit, url: link }));
};
