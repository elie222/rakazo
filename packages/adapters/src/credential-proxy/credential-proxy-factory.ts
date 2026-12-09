import type { CredentialProxyProvider } from "@rakazo/adapter-kit";
import { OneCliCredentialProxy } from "../providers/credential-proxy/onecli/onecli-credential-proxy.js";

/** The deployment's credential proxy, or undefined when none is configured. */
export function createCredentialProxyProvider(
  env: NodeJS.ProcessEnv = process.env,
): CredentialProxyProvider | undefined {
  const kind = env.CREDENTIAL_PROXY_PROVIDER?.trim().toLowerCase();
  if (!kind || kind === "disabled") return undefined;
  if (kind !== "onecli") throw new Error("Unknown credential proxy provider");
  return new OneCliCredentialProxy({
    baseUrl: env.CREDENTIAL_PROXY_BASE_URL?.trim() || undefined,
  });
}
