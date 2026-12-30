import type { ConnectorTool } from "@rakazo/adapter-kit";

export const CONNECT_CREDENTIAL_PROXY = "connect_credential_proxy";

/** The tool that connects a bot to the deployment's credential proxy, named after that proxy. */
export function connectCredentialProxyTool(proxy = "the credential proxy"): ConnectorTool {
  return {
    name: CONNECT_CREDENTIAL_PROXY,
    description: `Connect your shell to ${proxy}, which keeps the user's API keys and adds them to your shell's HTTPS calls, so the keys never reach you or the computer. Use it when the user asks for ${proxy}, or when a CLI or API needs a key you don't have. The first call returns a link and a code: give both to the user, then call again to wait while they approve.`,
    inputSchema: { type: "object", properties: {} },
  };
}
