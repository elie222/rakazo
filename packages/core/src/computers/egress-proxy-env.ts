const ALLOWED_PROXY_PROTOCOLS: ReadonlySet<string> = new Set([
  "http:",
  "https:",
  "socks5:",
  "socks5h:",
]);

const DEFAULT_NO_PROXY = "localhost,127.0.0.1,::1";

/**
 * Validate and normalize an egress proxy URL for bot computers.
 * Accepts only `http:`, `https:`, `socks5:`, and `socks5h:` schemes.
 */
export function parseEgressProxyUrl(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (!ALLOWED_PROXY_PROTOCOLS.has(parsed.protocol)) return null;
    if (!parsed.hostname) return null;
    return trimmed;
  } catch {
    return null;
  }
}

/**
 * Build shell/runtime proxy and optional custom-CA environment variables for a bot computer.
 * Returns an empty object when neither a valid proxy URL nor a CA bundle path is configured.
 */
export function buildComputerEgressProxyEnv(input: {
  proxyUrl?: string | null;
  noProxy?: string | null;
  caCertPath?: string | null;
}): Record<string, string> {
  const env: Record<string, string> = {};
  const proxyUrl = parseEgressProxyUrl(input.proxyUrl);
  if (proxyUrl) {
    const noProxy = input.noProxy?.trim() || DEFAULT_NO_PROXY;
    env.HTTP_PROXY = proxyUrl;
    env.HTTPS_PROXY = proxyUrl;
    env.ALL_PROXY = proxyUrl;
    env.NO_PROXY = noProxy;
    env.http_proxy = proxyUrl;
    env.https_proxy = proxyUrl;
    env.all_proxy = proxyUrl;
    env.no_proxy = noProxy;
  }
  const caCertPath = input.caCertPath?.trim();
  if (caCertPath) {
    env.SSL_CERT_FILE = caCertPath;
    env.CURL_CA_BUNDLE = caCertPath;
    env.GIT_SSL_CAINFO = caCertPath;
    env.REQUESTS_CA_BUNDLE = caCertPath;
    env.PIP_CERT = caCertPath;
    env.NODE_EXTRA_CA_CERTS = caCertPath;
  }
  return env;
}
