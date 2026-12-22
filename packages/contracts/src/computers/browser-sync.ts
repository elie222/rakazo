import * as z from "zod";
import { Id } from "../ids.js";

export const BrowserSyncModeSchema = z.enum(["allowlist", "all"]);
export type BrowserSyncMode = z.infer<typeof BrowserSyncModeSchema>;

const HOST_PORT_PATTERN =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|\[[0-9a-f:]+\])(?::[0-9]{1,5})?$/;

function parseHostParts(host: string): { hostname: string; port: string } | null {
  const parsed = URL.parse(`http://${host}`);
  if (!parsed) return null;
  return { hostname: parsed.hostname.toLowerCase(), port: parsed.port };
}

function trimLeadingDots(value: string): string {
  let start = 0;
  while (start < value.length && value.charCodeAt(start) === 46) start += 1;
  return start > 0 ? value.slice(start) : value;
}

function trimTrailingChar(value: string, charCode: number): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === charCode) end -= 1;
  return end < value.length ? value.slice(0, end) : value;
}

/** Normalize a website host (optional non-default port for self-hosted/local apps) or return null. */
export function normalizeBrowserSyncHost(raw: string): string | null {
  let value = raw.trim().toLowerCase();
  if (!value || value.length > 260) return null;
  if (value.startsWith("http://") || value.startsWith("https://")) {
    const parsed = URL.parse(value);
    if (!parsed || parsed.username || parsed.password) return null;
    value = parsed.host.toLowerCase();
  }
  value = trimTrailingChar(trimLeadingDots(value), 47);
  if (
    !value ||
    value.includes("/") ||
    value.includes("?") ||
    value.includes("#") ||
    /\s/.test(value)
  ) {
    return null;
  }
  if (!HOST_PORT_PATTERN.test(value)) return null;
  // Parse with https for :443 and http for :80 so explicit default ports normalize consistently.
  const scheme = value.endsWith(":443") ? "https" : "http";
  const parsed = URL.parse(`${scheme}://${value}`);
  if (!parsed) return null;
  return parsed.host.toLowerCase();
}

export const BrowserSyncHostSchema = z
  .string()
  .trim()
  .min(1)
  .max(260)
  .transform((value, ctx) => {
    const normalized = normalizeBrowserSyncHost(value);
    if (!normalized) {
      ctx.addIssue({
        code: "custom",
        message: "Enter a website hostname, such as example.com",
      });
      return z.NEVER;
    }
    return normalized;
  });

const BrowserSyncHostsSchema = z
  .array(BrowserSyncHostSchema)
  .max(200)
  .transform((hosts) => [...new Set(hosts)].sort());

const BrowserSyncOriginSchema = z
  .string()
  .trim()
  .max(2048)
  .refine(
    (value) => {
      const parsed = URL.parse(value);
      return (
        Boolean(parsed) &&
        (parsed!.protocol === "https:" || parsed!.protocol === "http:") &&
        !parsed!.username &&
        !parsed!.password &&
        parsed!.origin === value
      );
    },
    { error: "Origin must be an http(s) origin" },
  );

/** True when a cookie domain legitimately applies to `siteKey`'s hostname. */
function cookieDomainAppliesToSite(
  cookieDomain: string,
  siteKey: string,
  hostOnly?: boolean,
): boolean {
  const siteParts = parseHostParts(siteKey);
  if (!siteParts) return false;
  const siteHostname = siteParts.hostname.replace(/^\[|\]$/g, "");
  const isDotPrefixed = cookieDomain.startsWith(".");
  const normalizedDomain = cookieDomain.trim().toLowerCase().replace(/^\.+/, "");
  if (!normalizedDomain || /\s/.test(normalizedDomain) || normalizedDomain.includes("/")) {
    return false;
  }
  if (normalizedDomain === siteHostname) return true;
  if (hostOnly === true) return false;
  // Disallow single-label parent domains (e.g. ".com") as broad cookie scopes.
  if (!normalizedDomain.includes(".")) return false;
  if (!isDotPrefixed && cookieDomain.includes(":")) return false;
  return siteHostname.endsWith(`.${normalizedDomain}`);
}

/**
 * True when a cookie's effective domain scope overlaps any host in `excludedHosts`
 * (including a parent-domain cookie like `.example.com` when `bank.example.com` is excluded).
 */
export function cookieDomainCrossesExcluded(
  cookieDomain: string,
  excludedHosts: readonly string[],
  hostOnly?: boolean,
): boolean {
  if (excludedHosts.length === 0) return false;
  const normalizedDomain = cookieDomain.trim().toLowerCase().replace(/^\.+/, "");
  if (!normalizedDomain) return true;
  for (const raw of excludedHosts) {
    const entry = normalizeBrowserSyncHost(raw);
    if (!entry) continue;
    const entryParts = parseHostParts(entry);
    if (!entryParts) continue;
    const excludedHostname = entryParts.hostname.replace(/^\[|\]$/g, "");
    if (normalizedDomain === excludedHostname) return true;
    if (normalizedDomain.endsWith(`.${excludedHostname}`)) return true;
    if (hostOnly !== true && excludedHostname.endsWith(`.${normalizedDomain}`)) return true;
  }
  return false;
}

const BrowserSyncCookieSchema = z.object({
  name: z.string().min(1).max(4096),
  value: z.string().max(32_768),
  domain: z.string().min(1).max(255),
  path: z.string().min(1).max(4096).default("/"),
  expires: z.number().finite().optional(),
  httpOnly: z.boolean().default(false),
  secure: z.boolean().default(false),
  sameSite: z.enum(["Strict", "Lax", "None"]).optional(),
  session: z.boolean().optional(),
  hostOnly: z.boolean().optional(),
});

const BrowserSyncStorageEntrySchema = z.object({
  name: z.string().max(4096),
  value: z.string().max(512_000),
});

const BrowserSyncIndexedDbIndexSchema = z.object({
  name: z.string().max(512),
  keyPath: z.union([z.string(), z.array(z.string())]),
  unique: z.boolean().default(false),
  multiEntry: z.boolean().default(false),
});

const BrowserSyncIndexedDbStoreSchema = z.object({
  name: z.string().max(512),
  keyPath: z
    .union([z.string(), z.array(z.string())])
    .nullable()
    .default(null),
  autoIncrement: z.boolean().default(false),
  indexes: z.array(BrowserSyncIndexedDbIndexSchema).max(64).default([]),
  records: z
    .array(
      z.object({
        key: z.unknown(),
        value: z.unknown(),
      }),
    )
    .max(5_000)
    .default([]),
});

const BrowserSyncIndexedDbSchema = z.object({
  name: z.string().min(1).max(512),
  version: z.number().int().min(1).default(1),
  stores: z.array(BrowserSyncIndexedDbStoreSchema).max(64).default([]),
});

const BrowserSyncSiteBaseSchema = z.object({
  siteKey: BrowserSyncHostSchema,
  origin: BrowserSyncOriginSchema,
  cookies: z.array(BrowserSyncCookieSchema).max(500).default([]),
  /** Optional on upload so cookie-only updates preserve previously captured storage. */
  localStorage: z.array(BrowserSyncStorageEntrySchema).max(1_000).optional(),
  /** Optional on upload so cookie-only updates preserve previously captured IndexedDB. */
  indexedDB: z.array(BrowserSyncIndexedDbSchema).max(32).optional(),
  /** False when the extension could not read full storage (e.g. truncated or restricted tab). */
  storageComplete: z.boolean().optional(),
});

const BrowserSyncSitePayloadSchema = BrowserSyncSiteBaseSchema.superRefine((site, ctx) => {
  const originUrl = URL.parse(site.origin);
  const originHost = originUrl ? normalizeBrowserSyncHost(originUrl.host) : null;
  if (!originHost || originHost !== site.siteKey) {
    ctx.addIssue({
      code: "custom",
      path: ["origin"],
      message: "Origin host must match siteKey",
    });
  }
  for (let i = 0; i < site.cookies.length; i += 1) {
    const cookie = site.cookies[i]!;
    if (!cookieDomainAppliesToSite(cookie.domain, site.siteKey, cookie.hostOnly)) {
      ctx.addIssue({
        code: "custom",
        path: ["cookies", i, "domain"],
        message: `Cookie domain ${cookie.domain} does not apply to ${site.siteKey}`,
      });
    }
  }
});
export type BrowserSyncSitePayload = z.infer<typeof BrowserSyncSitePayloadSchema>;

/** Stored/hydrated site shape where storage arrays are always concrete. */
export const BrowserSyncStoredSiteSchema = BrowserSyncSiteBaseSchema.extend({
  localStorage: z.array(BrowserSyncStorageEntrySchema).max(1_000).default([]),
  indexedDB: z.array(BrowserSyncIndexedDbSchema).max(32).default([]),
  storageComplete: z.boolean().default(true),
});
export type BrowserSyncStoredSite = z.infer<typeof BrowserSyncStoredSiteSchema>;

export const BrowserSyncUploadSchema = z.object({
  sites: z.array(BrowserSyncSitePayloadSchema).min(1).max(100),
});

const BrowserSyncSiteSummarySchema = z.object({
  siteKey: z.string(),
  origin: z.string(),
  cookieCount: z.number().int().nonnegative(),
  storageCount: z.number().int().nonnegative(),
  updatedAt: z.string(),
});
export type BrowserSyncSiteSummary = z.infer<typeof BrowserSyncSiteSummarySchema>;

const BrowserSyncConnectionViewSchema = z.object({
  id: Id,
  name: z.string(),
  mode: BrowserSyncModeSchema,
  allowedHosts: z.array(z.string()),
  excludedHosts: z.array(z.string()),
  paused: z.boolean(),
  revision: z.number().int().nonnegative(),
  pairedAt: z.string().nullable(),
  lastSyncedAt: z.string().nullable(),
  createdAt: z.string(),
  ownedByCaller: z.boolean(),
});
export type BrowserSyncConnectionView = z.infer<typeof BrowserSyncConnectionViewSchema>;

export const BrowserSyncStatusSchema = z.object({
  enabled: z.boolean(),
  connection: BrowserSyncConnectionViewSchema.nullable(),
  sites: z.array(BrowserSyncSiteSummarySchema),
});
export type BrowserSyncStatus = z.infer<typeof BrowserSyncStatusSchema>;

export const BrowserSyncConnectResultSchema = z.object({
  connection: BrowserSyncConnectionViewSchema,
  connectionCode: z.string(),
  apiUrl: z.string(),
  token: z.string(),
  spaceName: z.string(),
});
export type BrowserSyncConnectResult = z.infer<typeof BrowserSyncConnectResultSchema>;

/** Chrome-side config update: the local extension is the authority for expanding sync scope. */
export const BrowserSyncConfigPatchSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  paused: z.boolean().optional(),
  mode: BrowserSyncModeSchema.optional(),
  allowedHosts: BrowserSyncHostsSchema.optional(),
  excludedHosts: BrowserSyncHostsSchema.optional(),
});
export type BrowserSyncConfigPatch = z.infer<typeof BrowserSyncConfigPatchSchema>;

/** Space Settings RPC update: can pause/resume or rename, never expand Chrome's upload scope. */
export const BrowserSyncServerPatchSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  paused: z.boolean().optional(),
});

/** True when `host` matches an entry exactly (including port if specified) or as a subdomain. */
function hostMatchesBrowserSyncList(host: string, entries: readonly string[]): boolean {
  const normalized = normalizeBrowserSyncHost(host);
  if (!normalized) return false;
  const hostParts = parseHostParts(normalized);
  if (!hostParts) return false;
  for (const raw of entries) {
    const entry = normalizeBrowserSyncHost(raw);
    if (!entry) continue;
    if (entry === normalized) return true;
    const entryParts = parseHostParts(entry);
    if (!entryParts) continue;
    // An entry without an explicit port matches the hostname (and subdomains) on any port.
    if (
      entryParts.port === "" &&
      (hostParts.hostname === entryParts.hostname ||
        hostParts.hostname.endsWith(`.${entryParts.hostname}`))
    ) {
      return true;
    }
  }
  return false;
}

export function isBrowserSyncHostAllowed(
  host: string,
  config: {
    mode: BrowserSyncMode;
    allowedHosts: readonly string[];
    excludedHosts: readonly string[];
  },
): boolean {
  // Explicit exclusions always win, including subdomains beneath an allowed parent domain.
  if (hostMatchesBrowserSyncList(host, config.excludedHosts)) return false;
  if (config.mode === "allowlist") {
    return hostMatchesBrowserSyncList(host, config.allowedHosts);
  }
  return true;
}

const CONNECTION_CODE_PREFIX = "rks1_";

export function encodeBrowserSyncConnectionCode(payload: {
  apiUrl: string;
  token: string;
  spaceName: string;
}): string {
  const json = JSON.stringify({
    apiUrl: trimTrailingChar(payload.apiUrl, 47),
    token: payload.token,
    spaceName: payload.spaceName,
  });
  const bytes = new TextEncoder().encode(json);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const encoded = trimTrailingChar(btoa(binary).replace(/\+/g, "-").replace(/\//g, "_"), 61);
  return `${CONNECTION_CODE_PREFIX}${encoded}`;
}
