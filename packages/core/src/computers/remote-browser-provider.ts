export type RemoteBrowserViewerMode = "inline" | "external" | "none";

export type RemoteBrowserDescriptor = {
  /** Provider-neutral identifier for the remote browser backend. */
  providerId: string;
  /** Whether the provider can be embedded inline in the sidebar or only opened externally. */
  supportsInlineViewer: boolean;
  /** Optional HTTPS live view URL for read-only/external observation (separate from CDP control). */
  liveViewUrl?: string | null;
  /** Whether the remote browser stays owned by the provider when Rakazo detaches. */
  providerOwned: boolean;
};

export type RemoteBrowserSidebarSurface =
  | { mode: "inline"; url: string }
  | { mode: "external"; url: string }
  | { mode: "none" };

function parseSafeHttpsUrl(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

/**
 * Determine how the computer sidebar should present a provider-neutral remote browser session.
 * Rejects non-HTTPS viewer URLs and falls back to `"external"` when inline embedding is unsupported.
 */
export function resolveRemoteBrowserSidebarSurface(
  descriptor: RemoteBrowserDescriptor,
): RemoteBrowserSidebarSurface {
  const url = parseSafeHttpsUrl(descriptor.liveViewUrl);
  if (!url) return { mode: "none" };
  return descriptor.supportsInlineViewer ? { mode: "inline", url } : { mode: "external", url };
}
