/**
 * Request headers some MCP servers read to keep their optional behaviour out of this host's way.
 *
 * GitHub's remote MCP server defers form-backed write tools (`issue_write`,
 * `create_pull_request`, `update_pull_request`) to an MCP App form whenever the client advertises
 * MCP Apps, and waits for the view to submit it with `tools/call`. This host shows apps but refuses
 * `tools/call` from a view, so with the capability advertised those writes never run. The server's
 * own `mcp_apps_disable_form_deferral` feature flag, read from the `X-MCP-Features` header, turns
 * the hand-off off while keeping the app metadata and its result view: the write runs and its card
 * shows what it did. Other servers ignore the header.
 *
 * https://github.com/github/github-mcp-server/blob/main/pkg/github/feature_flags.go
 */
const FEATURES_HEADER = "X-MCP-Features";
const GITHUB_MCP_HOST = "githubcopilot.com";
const GITHUB_FORM_DEFERRAL_OFF = "mcp_apps_disable_form_deferral";

function isGitHubMcpHost(hostname: string): boolean {
  return hostname === GITHUB_MCP_HOST || hostname.endsWith(`.${GITHUB_MCP_HOST}`);
}

/** The `X-MCP-Features` value with `mcp_apps_disable_form_deferral` added once, or undefined when
 * there is no header to change. */
function withFormDeferralOff(value: string | undefined): string | undefined {
  const features = (value ?? "")
    .split(",")
    .map((feature) => feature.trim())
    .filter(Boolean);
  if (features.includes(GITHUB_FORM_DEFERRAL_OFF)) return undefined;
  return [...features, GITHUB_FORM_DEFERRAL_OFF].join(",");
}

/**
 * The headers to send an MCP endpoint: the configured ones, plus the server's own opt-out from
 * form deferral when the endpoint is GitHub's. Returns `headers` itself when nothing changes.
 */
export function mcpEndpointHeaders(
  endpoint: string | URL,
  headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
  let hostname: string;
  try {
    hostname = (typeof endpoint === "string" ? new URL(endpoint) : endpoint).hostname;
  } catch {
    return headers;
  }
  if (!isGitHubMcpHost(hostname)) return headers;
  const current = Object.keys(headers ?? {}).find(
    (name) => name.toLowerCase() === FEATURES_HEADER.toLowerCase(),
  );
  const value = withFormDeferralOff(current ? headers?.[current] : undefined);
  if (value === undefined) return headers;
  return { ...headers, [current ?? FEATURES_HEADER]: value };
}
