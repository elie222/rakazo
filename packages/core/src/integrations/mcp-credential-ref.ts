export type McpCredentialRefValidation =
  | { ok: true; credentialRef: string | null }
  | { ok: false; error: string };

/**
 * Validate that an opaque `credentialRef` is mutually exclusive with raw `secret` or `headers`
 * when configuring a remote MCP server from chat.
 */
export function validateMcpCredentialRefChoice(input: {
  credentialRef?: string | null;
  secret?: string | null;
  headers?: Readonly<Record<string, string>> | null;
}): McpCredentialRefValidation {
  const ref = input.credentialRef?.trim() ?? "";
  const hasSecret = Boolean(input.secret?.trim());
  const hasHeaders = Boolean(input.headers && Object.keys(input.headers).length > 0);
  if (!ref) return { ok: true, credentialRef: null };
  if (hasSecret || hasHeaders) {
    return {
      ok: false,
      error: "Pass either credential_ref or raw secret/headers, not both.",
    };
  }
  return { ok: true, credentialRef: ref };
}

/**
 * Verify that an MCP server endpoint uses HTTPS and matches the saved credential's approved origin
 * exactly before backend token injection.
 */
export function isCredentialOriginAllowedForMcp(input: {
  endpoint: string;
  approvedOrigin: string;
}): boolean {
  let target: URL;
  let approved: URL;
  try {
    target = new URL(input.endpoint);
    approved = new URL(input.approvedOrigin);
  } catch {
    return false;
  }
  if (target.protocol !== "https:" || approved.protocol !== "https:") return false;
  return target.origin.toLowerCase() === approved.origin.toLowerCase();
}

/**
 * Redact raw credentials from MCP setup arguments before logging or echoing them back to a model
 * while keeping the opaque `credential_ref` visible for auditing.
 */
export function sanitizeMcpToolArgumentsForLog(
  args: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (key === "secret" && value !== undefined) {
      out[key] = "[REDACTED]";
      continue;
    }
    if (key === "headers" && value && typeof value === "object" && !Array.isArray(value)) {
      out[key] = Object.fromEntries(
        Object.keys(value as Record<string, unknown>).map((name) => [name, "[REDACTED]"]),
      );
      continue;
    }
    out[key] = value;
  }
  return out;
}
