/**
 * Moonshot AI's official Kimi Code CLI (`kimi`) on the server's own host, signed in by the
 * operator. Kept apart from the descriptor so the deployment model can name it without loading
 * anything else.
 */
export const KIMI_CODE_CLI_PROVIDER_ID = "kimi-code-cli";

/** What the deployment's host credentials are, for the existing "Uses this server's own …" line. */
export const KIMI_CODE_CLI_CREDENTIAL_SOURCE = "CLI";
