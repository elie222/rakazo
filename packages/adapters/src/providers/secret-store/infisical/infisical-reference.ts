export const INFISICAL_REF_READONLY_PREFIX = "infisical-ref:v1:";

const SECRET_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;

export interface InfisicalReferenceTarget {
  folder: string;
  key: string;
}

export interface InfisicalReferenceReadResult {
  ok: true;
  value: string;
}

export interface InfisicalReferenceReadFailure {
  ok: false;
  reason: "invalid_reference" | "folder_not_allowed" | "not_found" | "unavailable";
  /** Redacted diagnostic suitable for owners; never includes secret values or credentials. */
  diagnostic: string;
}

/**
 * Canonicalize an Infisical secret folder path.
 * Returns null for relative paths, traversal segments, backslashes, null bytes,
 * or whitespace-padded segments.
 */
export function canonicalizeInfisicalFolder(folder: string): string | null {
  if (typeof folder !== "string" || folder.length === 0) return null;
  if (folder.includes("\0") || folder.includes("\\")) return null;
  if (folder !== folder.trim() || !folder.startsWith("/")) return null;

  const rawSegments = folder.split("/");
  const segments: string[] = [];
  for (const segment of rawSegments) {
    if (segment === "") continue;
    if (segment === "." || segment === "..") return null;
    if (segment !== segment.trim()) return null;
    segments.push(segment);
  }
  return segments.length === 0 ? "/" : `/${segments.join("/")}`;
}

/**
 * Parse a comma-separated folder allowlist (for example `INFISICAL_REFERENCE_FOLDERS`)
 * into deduplicated canonical folder paths. Throws if any non-empty entry is invalid.
 */
export function parseInfisicalReferenceFolders(raw: string | undefined): string[] {
  if (!raw || raw.trim() === "") return [];
  const seen = new Set<string>();
  const folders: string[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const canonical = canonicalizeInfisicalFolder(trimmed);
    if (!canonical) {
      throw new Error("INFISICAL_REFERENCE_FOLDERS contains an invalid folder path.");
    }
    if (!seen.has(canonical)) {
      seen.add(canonical);
      folders.push(canonical);
    }
  }
  return folders;
}

/**
 * Check whether a target folder falls strictly inside one of the allowed folders.
 * Boundary checks compare canonical paths segment-by-segment so `/apps/github`
 * does not match `/apps/git`.
 */
export function isInfisicalFolderAllowed(
  folder: string,
  allowedFolders: readonly string[],
): boolean {
  const target = canonicalizeInfisicalFolder(folder);
  if (!target || allowedFolders.length === 0) return false;
  for (const entry of allowedFolders) {
    const allowed = canonicalizeInfisicalFolder(entry);
    if (!allowed) continue;
    if (allowed === "/") return true;
    if (target === allowed || target.startsWith(`${allowed}/`)) return true;
  }
  return false;
}

/**
 * Validate an Infisical key name suitable for read-only command-variable references.
 */
export function validateInfisicalReferenceKey(key: string): boolean {
  return typeof key === "string" && SECRET_KEY_PATTERN.test(key);
}

/**
 * Quick check to distinguish read-only external references (`infisical-ref:v1:`)
 * from writable Rakazo-owned secrets (`infisical:v1:`).
 */
export function isInfisicalReference(ref: string): boolean {
  return typeof ref === "string" && ref.startsWith(INFISICAL_REF_READONLY_PREFIX);
}

/**
 * Encode a canonical folder and key into a read-only reference string.
 * Throws if the folder path or key name is invalid.
 */
export function formatInfisicalReference(folder: string, key: string): string {
  const canonical = canonicalizeInfisicalFolder(folder);
  if (!canonical) {
    throw new Error("Invalid Infisical reference folder path.");
  }
  if (!validateInfisicalReferenceKey(key)) {
    throw new Error("Invalid Infisical reference key name.");
  }
  return `${INFISICAL_REF_READONLY_PREFIX}${encodeURIComponent(canonical)}:${encodeURIComponent(key)}`;
}

/**
 * Decode and validate a read-only Infisical reference string.
 * Returns null if malformed or if the decoded folder/key fails validation.
 */
export function parseInfisicalReference(ref: string): InfisicalReferenceTarget | null {
  if (!isInfisicalReference(ref)) return null;
  const body = ref.slice(INFISICAL_REF_READONLY_PREFIX.length);
  const sep = body.indexOf(":");
  if (sep <= 0 || sep === body.length - 1 || body.indexOf(":", sep + 1) !== -1) return null;

  let folder: string;
  let key: string;
  try {
    folder = decodeURIComponent(body.slice(0, sep));
    key = decodeURIComponent(body.slice(sep + 1));
  } catch {
    return null;
  }

  const canonical = canonicalizeInfisicalFolder(folder);
  if (!canonical || !validateInfisicalReferenceKey(key)) return null;
  return { folder: canonical, key };
}

export interface ReadInfisicalReferenceOptions {
  ref: string;
  baseUrl: string;
  accessToken: string;
  projectId: string;
  environment: string;
  allowedFolders: readonly string[];
  fetch?: typeof fetch;
  signal?: AbortSignal;
}

/**
 * Perform a targeted read-only GET for an existing Infisical key.
 * Re-validates canonical folder boundaries on every read and never writes or deletes.
 */
export async function readInfisicalReference(
  options: ReadInfisicalReferenceOptions,
): Promise<InfisicalReferenceReadResult | InfisicalReferenceReadFailure> {
  const target = parseInfisicalReference(options.ref);
  if (!target) {
    return {
      ok: false,
      reason: "invalid_reference",
      diagnostic: "Infisical reference is malformed.",
    };
  }
  if (!isInfisicalFolderAllowed(target.folder, options.allowedFolders)) {
    return {
      ok: false,
      reason: "folder_not_allowed",
      diagnostic: `Infisical reference folder ${target.folder} is outside the approved allowlist.`,
    };
  }

  const query = new URLSearchParams({
    workspaceId: options.projectId,
    environment: options.environment,
    secretPath: target.folder,
  });
  const url = `${options.baseUrl.replace(/\/$/, "")}/api/v4/secrets/${encodeURIComponent(target.key)}?${query.toString()}`;
  const fetcher = options.fetch ?? fetch;

  try {
    const response = await fetcher(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${options.accessToken}`,
        Accept: "application/json",
      },
      signal: options.signal,
    });
    if (response.status === 404) {
      await response.body?.cancel();
      return {
        ok: false,
        reason: "not_found",
        diagnostic: `Referenced key ${target.key} in ${target.folder} was not found.`,
      };
    }
    if (!response.ok) {
      await response.body?.cancel();
      return {
        ok: false,
        reason: "unavailable",
        diagnostic: `Infisical reference read failed with status ${response.status}.`,
      };
    }
    const payload = (await response.json()) as { secret?: { secretValue?: unknown } };
    const value = payload?.secret?.secretValue;
    if (typeof value !== "string") {
      return {
        ok: false,
        reason: "unavailable",
        diagnostic: "Infisical reference response did not include a string secret value.",
      };
    }
    return { ok: true, value };
  } catch {
    return {
      ok: false,
      reason: "unavailable",
      diagnostic: "Infisical reference read could not reach the secret store.",
    };
  }
}
