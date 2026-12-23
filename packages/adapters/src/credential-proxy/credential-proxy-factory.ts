import type { CredentialProxyProvider } from "@rakazo/adapter-kit";
import { OneCliCredentialProxy } from "../providers/credential-proxy/onecli/onecli-credential-proxy.js";

/** The deployment's credential proxy, or undefined when none is configured. */
export function createCredentialProxyProvider(
  env: NodeJS.ProcessEnv = process.env,
): CredentialProxyProvider | undefined {
  const kind = env.CREDENTIAL_PROXY_PROVIDER?.trim().toLowerCase();
  if (!kind || kind === "disabled") return undefined;
  if (kind !== "onecli") throw new Error("Unknown credential proxy provider");
  return new OneCliCredentialProxy({ baseUrl: credentialProxyBaseUrl(env) });
}

/**
 * The proxy's base URL. A bot's agent credential is sent to it, so a plaintext URL is refused
 * unless its host is loopback (`localhost`, `::1` or `127.0.0.0/8`), where a proxy running next to
 * the app may speak HTTP. Anything else needs HTTPS, or an operator who trusts their own network
 * says so. Whether the bot computers reach that address is deployment guidance, not something this
 * check can know.
 */
function credentialProxyBaseUrl(env: NodeJS.ProcessEnv): string | undefined {
  const raw = env.CREDENTIAL_PROXY_BASE_URL?.trim();
  if (!raw) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Invalid CREDENTIAL_PROXY_BASE_URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new Error("Invalid CREDENTIAL_PROXY_BASE_URL");
  if (
    url.protocol === "http:" &&
    !isLoopbackHostname(url.hostname) &&
    env.CREDENTIAL_PROXY_ALLOW_INSECURE_HTTP !== "true"
  )
    throw new Error(
      "CREDENTIAL_PROXY_BASE_URL requires HTTPS or CREDENTIAL_PROXY_ALLOW_INSECURE_HTTP=true",
    );
  return raw;
}

/** `localhost`, `::1` or any 127.0.0.0/8 address, as a URL keeps them. */
function isLoopbackHostname(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "[::1]" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)
  );
}
