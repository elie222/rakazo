import type { DesktopDownloads } from "../src/github.js";
import { DESKTOP_PLATFORMS, fetchDesktopDownloads } from "../src/github.js";
import { LATEST_RELEASE_URL } from "../src/site.js";

// Edge functions are bundled, which resolves the extensionless source imports.
export const config = { runtime: "edge" };

const NOT_FOUND = () =>
  new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });

/** Redirects to the newest installer so a desktop release needs no site rebuild. */
export async function fetchDownload(
  request: Request,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const platform = new URL(request.url).searchParams.get("platform");
  // No parameter means "the newest installer". Every other value has to name a platform this
  // site publishes for: a typo, an empty value or a name that only exists on Object.prototype is
  // a broken link, and answering it with a redirect hides the mistake from whoever published it.
  if (platform === null) return redirect(LATEST_RELEASE_URL);
  if (!(DESKTOP_PLATFORMS as readonly string[]).includes(platform)) return NOT_FOUND();
  const listed = await fetchDesktopDownloads(fetchImpl);
  const location = listed[platform as keyof DesktopDownloads];
  // A lookup that failed (rate limit, timeout, GitHub unreachable) already answers with an empty
  // map. Falling back then keeps a working link working through an outage, instead of reporting a
  // build missing that we never managed to look up.
  if (!location)
    return Object.keys(listed).length === 0 ? redirect(LATEST_RELEASE_URL) : NOT_FOUND();
  return redirect(location);
}

function redirect(location: string): Response {
  return new Response(null, {
    status: 302,
    headers: {
      Location: location,
      "Cache-Control": "public, max-age=0, s-maxage=300, stale-while-revalidate=86400",
    },
  });
}

export function GET(request: Request): Promise<Response> {
  return fetchDownload(request);
}
