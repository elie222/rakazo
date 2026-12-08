import { vi } from "vitest";
import type { CleverSeeWebOptions } from "./cleversee-web.js";

const publicResolver = async () => [{ address: "203.0.113.10", family: 4 as const }];

type RecordedCleverSeeCall = {
  url: string;
  method: string;
  headers: Headers;
  body: Record<string, unknown>;
  signal: AbortSignal;
};

/** Offline HTTP peer for Aliyun CleverSee search/unified and readpage endpoints. */
export function cleverSeeHttpFixture(options?: {
  apiKey?: string;
  searchResult?: unknown;
  readpageResult?: unknown;
  handler?: (call: RecordedCleverSeeCall) => Promise<Response> | Response;
}) {
  const calls: RecordedCleverSeeCall[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const request = new Request(input, init);
    const rawBody = await request.text();
    const parsedBody = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
    const recorded: RecordedCleverSeeCall = {
      url: request.url,
      method: request.method,
      headers: request.headers,
      body: parsedBody,
      signal: request.signal,
    };
    calls.push(recorded);
    if (options?.handler) return options.handler(recorded);
    if (request.url.endsWith("/search/unified")) {
      return Response.json(
        options?.searchResult ?? {
          requestId: "req-search-1",
          pageItems: [
            {
              title: "Source",
              link: "https://example.test/page",
              snippet: "Useful evidence",
              mainText: null,
              markdownText: null,
              summary: null,
            },
          ],
        },
      );
    }
    if (request.url.endsWith("/readpage/basic") || request.url.endsWith("/readpage/scrape")) {
      return Response.json(
        options?.readpageResult ?? {
          requestId: "req-readpage-1",
          data: {
            statusCode: 200,
            errorMessage: null,
            markdown: "Page text ".repeat(30),
            metadata: {
              title: "Source",
              url: "https://example.test/page",
              redirectedUrl: "https://example.test/page",
            },
          },
        },
      );
    }
    return new Response("Not Found", { status: 404 });
  });

  const network: CleverSeeWebOptions = {
    fetch,
    resolveHostname: publicResolver,
    apiKey: options?.apiKey ?? "synthetic-cleversee-key",
  };
  return { calls, fetch, network };
}
