import { z } from "zod";
import type { JsonWebSearch } from "../../../web/json-web-search.js";
import { searchResultSource } from "../../../web/json-web-search.js";

const responseSchema = z.object({
  results: z.array(searchResultSource.refine(({ url }) => URL.canParse(url))),
});

export const jsonSearch: JsonWebSearch = async (query, _maxResults, request) => {
  const endpoint = URL.parse(process.env.WEB_SEARCH_URL?.trim() ?? "");
  if (
    endpoint?.protocol !== "https:" ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  ) {
    throw new Error("JSON web search needs a public HTTPS WEB_SEARCH_URL");
  }
  const key = process.env.WEB_SEARCH_API_KEY?.trim();
  if (!key || /\s/.test(key)) throw new Error("JSON web search needs WEB_SEARCH_API_KEY");
  const result = responseSchema.safeParse(
    await request(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify({ query }),
    }),
  );
  if (!result.success) throw new Error("Invalid JSON search response");
  return result.data.results;
};
