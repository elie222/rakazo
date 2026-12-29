/** What the edge middleware asks the marketing pages to do with a page request. */
export type EdgeRoute =
  | { kind: "continue"; headers?: [string, string][] }
  | { kind: "rewrite"; pathname: string; headers?: [string, string][] }
  | { kind: "redirect"; location: string };

export type MarketingEdge = (request: Request, url: URL) => Promise<EdgeRoute | undefined>;
