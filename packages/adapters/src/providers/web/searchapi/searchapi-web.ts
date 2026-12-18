import { WebProviderBusyError } from "@rakazo/adapter-kit";
import { z } from "zod";
import type { JsonWebSearch } from "../../../web/json-web-search.js";

const responseSchema = z.union([
  z.object({
    organic_results: z.array(
      z.object({
        link: z.string().max(8192),
        title: z.string().nullish(),
        snippet: z.string().nullish(),
        date: z.unknown().optional(),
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
  // Google sometimes returns an opaque `google.com/goto` redirect instead of the page. Its host is
  // google.com, so site approval would trust the wrong site, and the token cannot be decoded: drop it.
  const pages = hits.filter(({ link }) => !isGoogleRedirect(link));
  // A page of nothing but redirects is not an empty search: let the next provider try the query.
  // No wait is asked for, because the next query can come back with real links.
  if (hits.length && !pages.length) {
    throw new WebProviderBusyError("SearchApi returned only Google redirect links.", {
      retryAfterMs: 0,
    });
  }
  return pages.map(({ link, date, ...hit }) => ({
    ...hit,
    url: link,
    published: isoDay(date),
  }));
};

const isGoogleRedirect = (link: string) => {
  const url = URL.parse(link);
  return url?.hostname === "www.google.com" && url.pathname === "/goto";
};

const MONTHS = "JanFebMarAprMayJunJulAugSepOctNovDec";

/** Google dates read `Jul 28, 2026`. Relative ones (`3 days ago`) name no exact day: skip them. */
const isoDay = (date: unknown) => {
  const [, month, day, year] =
    (typeof date === "string" && /^([A-Z][a-z]{2}) (\d{1,2}), (\d{4})$/.exec(date)) || [];
  const index = month ? MONTHS.indexOf(month) : -1;
  if (index < 0 || index % 3 || !day) return undefined;
  return `${year}-${String(index / 3 + 1).padStart(2, "0")}-${day.padStart(2, "0")}`;
};
