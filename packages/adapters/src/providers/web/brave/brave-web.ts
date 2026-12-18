import { z } from "zod";
import type { JsonWebSearch } from "../../../web/json-web-search.js";
import { searchResultSource } from "../../../web/json-web-search.js";

const responseSchema = z.object({
  grounding: z.object({
    generic: z.array(searchResultSource.extend({ snippets: z.array(z.string()) })),
  }),
  // Keyed by result URL; `age` is [long date, YYYY-MM-DD, relative age] when known.
  sources: z
    .record(
      z.string(),
      z
        .object({ age: z.array(z.unknown()) })
        .nullish()
        .catch(null),
    )
    .nullish()
    .catch(null),
});

export const braveSearch: JsonWebSearch = async (query, maxResults, request) => {
  const key = process.env.WEB_SEARCH_API_KEY?.trim();
  if (!key) throw new Error("Brave web search needs WEB_SEARCH_API_KEY");
  const result = responseSchema.safeParse(
    await request("https://api.search.brave.com/res/v1/llm/context", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Subscription-Token": key },
      body: JSON.stringify({ q: query, maximum_number_of_urls: maxResults }),
    }),
  );
  if (!result.success) throw new Error("Invalid Brave search response");
  const { grounding, sources } = result.data;
  return grounding.generic.map((hit) => ({
    ...hit,
    snippet: hit.snippets.join("\n\n"),
    published: sources?.[hit.url]?.age[1],
  }));
};
