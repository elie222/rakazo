import { z } from "zod";
import type { JsonWebSearch } from "../../../web/json-web-search.js";
import { searchResultSource } from "../../../web/json-web-search.js";

const responseSchema = z.object({
  results: z.array(
    searchResultSource.extend({
      highlights: z.array(z.string()).nullish(),
      publishedDate: z.unknown().optional(),
    }),
  ),
});

export const exaSearch: JsonWebSearch = async (query, maxResults, request) => {
  const key = process.env.WEB_SEARCH_API_KEY?.trim();
  if (!key) throw new Error("Exa web search needs WEB_SEARCH_API_KEY");
  const result = responseSchema.safeParse(
    await request("https://api.exa.ai/search", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": key },
      body: JSON.stringify({
        query,
        type: "auto",
        numResults: maxResults,
        contents: { highlights: true },
      }),
    }),
  );
  if (!result.success) throw new Error("Invalid Exa search response");
  return result.data.results.map((hit) => ({
    ...hit,
    snippet: hit.highlights?.join("\n\n"),
    published: hit.publishedDate,
  }));
};
