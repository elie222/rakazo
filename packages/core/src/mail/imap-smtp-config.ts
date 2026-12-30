export type ImapSmtpTlsMode = "tls" | "starttls" | "none";

export type ImapSmtpServerConfig = {
  host: string;
  port: number;
  tls: ImapSmtpTlsMode;
  username: string;
};

export type ImapSmtpValidationResult =
  | { ok: true; config: ImapSmtpServerConfig }
  | { ok: false; error: string };

const TLS_MODES: ReadonlySet<string> = new Set(["tls", "starttls", "none"]);

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Validate non-secret IMAP/SMTP endpoint settings before storing or connecting.
 */
export function validateImapSmtpServerConfig(input: {
  host: string;
  port: number;
  tls: string;
  username: string;
}): ImapSmtpValidationResult {
  const host = input.host.trim();
  if (!host || hasControlChar(host) || /\s/.test(host)) {
    return { ok: false, error: "Server host is required and must not contain spaces." };
  }
  if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65_535) {
    return { ok: false, error: "Server port must be an integer between 1 and 65535." };
  }
  const tls = input.tls.trim().toLowerCase();
  if (!TLS_MODES.has(tls)) {
    return { ok: false, error: "TLS mode must be tls, starttls, or none." };
  }
  const username = input.username.trim();
  if (!username || hasControlChar(username)) {
    return { ok: false, error: "Username is required." };
  }
  return {
    ok: true,
    config: {
      host,
      port: input.port,
      tls: tls as ImapSmtpTlsMode,
      username,
    },
  };
}

/**
 * Build RFC-style `In-Reply-To` and deduplicated `References` headers so outbound
 * SMTP replies stay attached to the original mail thread.
 */
export function buildReplyThreadHeaders(input: {
  parentMessageId?: string | null;
  parentReferences?: readonly string[] | string | null;
}): { inReplyTo?: string; references?: string } {
  const parentId = input.parentMessageId?.trim() || "";
  const rawRefs = Array.isArray(input.parentReferences)
    ? input.parentReferences
    : typeof input.parentReferences === "string"
      ? input.parentReferences.split(/\s+/)
      : [];
  const ordered = new Set<string>();
  for (const ref of rawRefs) {
    const trimmed = ref.trim();
    if (trimmed) ordered.add(trimmed);
  }
  if (parentId) ordered.add(parentId);
  return {
    ...(parentId ? { inReplyTo: parentId } : {}),
    ...(ordered.size > 0 ? { references: [...ordered].join(" ") } : {}),
  };
}
