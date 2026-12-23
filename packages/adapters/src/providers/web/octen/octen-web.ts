import { z } from "zod";
import type { JsonWebSearch } from "../../../web/json-web-search.js";
import { searchResultSource } from "../../../web/json-web-search.js";

const responseSchema = z.object({
  code: z.literal(0),
  data: z.object({
    results: z.array(
      searchResultSource.extend({
        highlight: z.string().nullish(),
        time_published: z.unknown().optional(),
      }),
    ),
  }),
});

export const octenSearch: JsonWebSearch = async (query, maxResults, request) => {
  const key = process.env.WEB_SEARCH_API_KEY?.trim();
  if (!key) throw new Error("Octen web search needs WEB_SEARCH_API_KEY");
  const result = responseSchema.safeParse(
    await request("https://api.octen.ai/search", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": key },
      body: JSON.stringify({ query, count: maxResults }),
    }),
  );
  if (!result.success) throw new Error("Invalid Octen search response");
  return result.data.data.results.map((hit) => ({
    ...hit,
    snippet: hit.highlight,
    published: hit.time_published,
  }));
};
