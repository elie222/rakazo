import { CONNECT_CREDENTIAL_PROXY } from "./credential-proxy.tool-definition.js";

/** Told to a bot whose shell commands go through the proxy. */
export function credentialProxyInstruction(proxy: string): string {
  return `Your shell's HTTPS calls go through ${proxy}, which adds the API keys the user keeps there: call APIs and CLIs without a key, and don't ask the user for a key ${proxy} may hold. When a CLI insists on a key, give it a placeholder such as \`x\` (\`GH_TOKEN=x gh api user\`). Make calls with \`curl\`, Node \`fetch\` or Python \`requests\`: \`wget\` and Python's \`urllib\` can fail or hang through ${proxy}. When ${proxy} refuses a call, its answer says why and what the user can do.`;
}

/** Why a shell command ran without the proxy. */
export function credentialProxySkippedNotice(
  proxy: string,
  reason: "refused" | "unavailable" | "setup",
  credentialName: string,
): string {
  const skipped = "so this command ran without it and its calls carried no kept keys.";
  if (reason === "refused") {
    return `${proxy} refused the saved ${credentialName}, ${skipped} Its connection may have ended: to connect again, forget_secret ${credentialName}, then call ${CONNECT_CREDENTIAL_PROXY}.`;
  }
  if (reason === "setup") return `${proxy} could not be set up on this computer, ${skipped}`;
  return `${proxy} could not be reached, ${skipped}`;
}

export function credentialProxySignUpStarted(proxy: string): string {
  return `Give the user this link and code now, then call ${CONNECT_CREDENTIAL_PROXY} again to wait while they sign in to ${proxy} and approve.`;
}

export function credentialProxyConnected(proxy: string, expiresAt: Date | null): string {
  const connected = `Connected. From your next shell command on, its HTTPS calls go through ${proxy}.`;
  return expiresAt
    ? `${connected} The connection ends at ${expiresAt.toISOString()}: tell the user, who can keep it longer in ${proxy}.`
    : connected;
}

export function credentialProxyAlreadySaved(credentialName: string): string {
  return `${credentialName} is already saved, so this bot is connected. To connect anew, forget_secret ${credentialName} first.`;
}

export function credentialProxySignUpEnded(proxy: string, reason: "denied" | "expired"): string {
  return reason === "denied"
    ? `The user did not approve the connection in ${proxy}.`
    : `The code expired before the user approved it. Call ${CONNECT_CREDENTIAL_PROXY} again for a new one if they still want to connect.`;
}

export const CREDENTIAL_PROXY_WAIT_STOPPED = `Stopped waiting before the user approved. Call ${CONNECT_CREDENTIAL_PROXY} again for a new link and code.`;

export const CREDENTIAL_PROXY_CODE_NOT_SHOWN = `The user has not seen the link and code yet. Write both in your reply now, then call ${CONNECT_CREDENTIAL_PROXY} again to wait.`;

export const CREDENTIAL_PROXY_UNAVAILABLE =
  "Connecting a credential proxy is unavailable in this run.";
