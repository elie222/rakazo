import { z } from "zod";
import type { JsonWebSearch } from "../../../web/json-web-search.js";
import { searchResultSource } from "../../../web/json-web-search.js";

const responseSchema = z.object({
  data: z.object({
    sources: z.array(
      searchResultSource.extend({
        url: z.string().max(8192).nullish(),
        snippet: z.string().nullish(),
        highlights: z.array(z.string()).nullish(),
      }),
    ),
  }),
});

export const specstreamSearch: JsonWebSearch = async (query, maxResults, request) => {
  const key = process.env.WEB_SEARCH_API_KEY?.trim();
  if (!key) throw new Error("SpecStream web search needs WEB_SEARCH_API_KEY");
  const result = responseSchema.safeParse(
    await request("https://api.specstream.ai/v1/web-search", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify({ q: query, num: maxResults, speed: "fast" }),
    }),
  );
  if (!result.success) throw new Error("Invalid SpecStream search response");
  return result.data.data.sources.flatMap(({ url, ...hit }) =>
    url ? [{ ...hit, url, snippet: hit.snippet || hit.highlights?.join("\n\n") }] : [],
  );
};
