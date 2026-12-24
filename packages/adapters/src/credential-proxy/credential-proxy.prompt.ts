import { CONNECT_CREDENTIAL_PROXY } from "./credential-proxy.tool-definition.js";

/** Told to a bot whose shell commands go through the proxy. */
export function credentialProxyInstruction(proxy: string): string {
  return `Your shell's HTTPS calls go through ${proxy}, which adds the API keys the user keeps there: call APIs and CLIs without a key, and don't ask the user for a key ${proxy} may hold. When a CLI insists on a key, give it a placeholder such as \`x\` (\`GH_TOKEN=x gh api user\`). Make calls with \`curl\`, Node \`fetch\` or Python \`requests\`: \`wget\` and Python's \`urllib\` can fail or hang through ${proxy}. When ${proxy} refuses a call, its answer says why and what the user can do.`;
}

/** A paused connection comes back by itself, so a new one would only add a second. */
function pausedNote(proxy: string): string {
  return `Nobody ended the connection: it works again by itself once what started it, such as the person who connected it, regains access in ${proxy}. Tell the user, and don't connect again.`;
}

/** A key of another kind under the credential's name is the owner's, which a connection would replace. */
function moveKeyNote(): string {
  return `Tell the user to move that key to another name or remove it in the Vault, then call ${CONNECT_CREDENTIAL_PROXY} again.`;
}

/** Why a shell command ran without the proxy. */
export function credentialProxySkippedNotice(
  proxy: string,
  reason: "refused" | "wrongKind" | "paused" | "unavailable" | "setup",
  credentialName: string,
): string {
  const skipped = "so this command ran without it and its calls carried no kept keys.";
  if (reason === "refused") {
    return `${proxy} refused the saved ${credentialName}, ${skipped} Its connection may have ended: call ${CONNECT_CREDENTIAL_PROXY} to connect again.`;
  }
  if (reason === "wrongKind") {
    return `The saved ${credentialName} holds a key that is not a ${proxy} connection, ${skipped} ${moveKeyNote()}`;
  }
  if (reason === "paused") {
    return `${proxy} paused the saved ${credentialName}, ${skipped} ${pausedNote(proxy)}`;
  }
  if (reason === "setup") return `${proxy} could not be set up on this computer, ${skipped}`;
  return `${proxy} could not be reached, ${skipped}`;
}

export function credentialProxySignUpStarted(proxy: string): string {
  return `Give the user this link and code now, then call ${CONNECT_CREDENTIAL_PROXY} again to wait while they sign in to ${proxy} and approve.`;
}

/** When a connection ends, said whenever one is connected or found, so the user can keep it longer. */
function endsNote(proxy: string, expiresAt: Date | null): string {
  return expiresAt
    ? ` The connection ends at ${expiresAt.toISOString()}: tell the user, who can keep it longer in ${proxy}.`
    : "";
}

export function credentialProxyConnected(proxy: string, expiresAt: Date | null): string {
  return `Connected. From your next shell command on, its HTTPS calls go through ${proxy}.${endsNote(proxy, expiresAt)}`;
}

export function credentialProxyAlreadySaved(
  proxy: string,
  credentialName: string,
  expiresAt: Date | null,
): string {
  return `${credentialName} is saved and ${proxy} takes it, so this bot is connected.${endsNote(proxy, expiresAt)} To connect anew, the user disconnects it in ${proxy} first.`;
}

export function credentialProxyPaused(proxy: string, credentialName: string): string {
  return `${credentialName} is saved, and ${proxy} paused it. ${pausedNote(proxy)}`;
}

export function credentialProxyNameTaken(credentialName: string): string {
  return `Another kind of item is saved as ${credentialName}, so a connection could not be saved. The user can rename or remove it in the Vault first.`;
}

export function credentialProxyWrongKind(proxy: string, credentialName: string): string {
  return `${credentialName} holds a key that is not a ${proxy} connection, and a connection would replace it. ${moveKeyNote()}`;
}

export function credentialProxyChangedMeanwhile(proxy: string, credentialName: string): string {
  return `${credentialName} was saved, changed or removed in the vault while the user approved, so this new connection was not saved. Tell the user to end it in ${proxy}, then call ${CONNECT_CREDENTIAL_PROXY} again if this bot still can't connect.`;
}

/** The vault refused to save an approved connection, for a reason the user can act on. */
export function credentialProxyNotSaved(proxy: string, reason: string): string {
  return `The vault refused to save this new connection ("${reason}"). Tell the user, and that they can end it in ${proxy}.`;
}

export function credentialProxySignUpEnded(proxy: string, reason: "denied" | "expired"): string {
  return reason === "denied"
    ? `The user did not approve the connection in ${proxy}.`
    : `The code expired before the user approved it. Call ${CONNECT_CREDENTIAL_PROXY} again for a new one if they still want to connect.`;
}

export const CREDENTIAL_PROXY_WAIT_ENDED = `The connection this call was to wait on ended before it ran. Call ${CONNECT_CREDENTIAL_PROXY} again if the user still wants to connect.`;

export const CREDENTIAL_PROXY_WAIT_STOPPED = `Stopped waiting before the user approved. Call ${CONNECT_CREDENTIAL_PROXY} again for a new link and code.`;

export const CREDENTIAL_PROXY_CODE_NOT_SHOWN = `The user has not seen the link and code yet. Write both in your reply now, then call ${CONNECT_CREDENTIAL_PROXY} again to wait.`;

export const CREDENTIAL_PROXY_UNAVAILABLE =
  "Connecting a credential proxy is unavailable in this run.";
