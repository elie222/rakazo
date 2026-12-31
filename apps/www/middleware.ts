import { next, rewrite } from "@vercel/functions";
import {
  AGENT_DISCOVERY_LINKS,
  getMarkdownAlternate,
  negotiateRepresentation,
} from "./src/agent-content.js";
import { marketingEdge } from "./src/marketing-edge";

const VARY_HEADER = "Accept, Accept-Encoding";
const APEX_ORIGIN = "https://rakazo.com";
const WWW_HOST = "www.rakazo.com";

export const config = {
  matcher: ["/((?!api|_astro|.*\\..*).*)", "/sitemap.xml"],
};

function permanentRedirect(location: string): Response {
  return new Response(null, {
    status: 301,
    headers: { Location: location },
  });
}

const MARKDOWN_HEADERS = {
  "Content-Language": "en",
  "Content-Type": "text/markdown; charset=utf-8",
  Link: AGENT_DISCOVERY_LINKS,
  Vary: VARY_HEADER,
};

/** The fetched response's caching headers, so a proxied Markdown page revalidates like the file. */
function cachingHeaders(response: Response): Record<string, string> {
  return Object.fromEntries(
    ["Cache-Control", "ETag", "Last-Modified"].flatMap((name) => {
      const value = response.headers.get(name);
      return value ? [[name, value]] : [];
    }),
  );
}

/** Serves a page's Markdown twin, or the Markdown 404 when the path has no page. */
async function markdownTwin(request: Request, twin: URL): Promise<Response> {
  // Serve whole Markdown documents, including the fallback for missing pages.
  const headers = new Headers(request.headers);
  headers.delete("Range");
  headers.delete("If-Range");
  const init = { method: request.method, headers };
  const found = await fetch(twin, init);
  if (found.status !== 404)
    return new Response(found.body, {
      status: found.status,
      headers: { ...cachingHeaders(found), ...MARKDOWN_HEADERS },
    });
  const notFound = await fetch(new URL("/404.md", twin), init);
  return new Response(notFound.body, {
    status: 404,
    headers: { ...cachingHeaders(notFound), ...MARKDOWN_HEADERS, "X-Robots-Tag": "noindex" },
  });
}

export default async function middleware(request: Request): Promise<Response> {
  const url = new URL(request.url);

  if (url.hostname.toLowerCase() === WWW_HOST) {
    // Set the path after parsing the origin so leading slashes cannot replace the host.
    const destination = new URL(APEX_ORIGIN);
    destination.pathname = url.pathname;
    destination.search = url.search;
    return permanentRedirect(destination.toString());
  }

  if (url.pathname === "/sitemap.xml") return rewrite(new URL("/sitemap-index.xml", url));

  if (request.method !== "GET" && request.method !== "HEAD") return next();

  const markdownAlternate = getMarkdownAlternate(url.pathname);
  if (markdownAlternate && negotiateRepresentation(request.headers.get("accept")) === "markdown") {
    const destination = new URL(url);
    destination.pathname = markdownAlternate;
    return markdownTwin(request, destination);
  }
  const headers = {
    Link: [
      AGENT_DISCOVERY_LINKS,
      ...(markdownAlternate
        ? [`<${markdownAlternate}>; rel="alternate"; type="text/markdown"`]
        : []),
    ].join(", "),
    Vary: VARY_HEADER,
  };

  // The marketing pages may serve another version of a page, such as an experiment's variant.
  const route = await marketingEdge?.(request, url);
  if (route?.kind === "redirect") {
    return new Response(null, { status: 302, headers: { Location: route.location } });
  }
  const responseHeaders: [string, string][] = [
    ...Object.entries(headers),
    ...(route?.headers ?? []),
  ];
  if (route?.kind === "rewrite") {
    const destination = new URL(url);
    destination.pathname = route.pathname;
    return rewrite(destination, { headers: responseHeaders });
  }
  return next({ headers: responseHeaders });
}
