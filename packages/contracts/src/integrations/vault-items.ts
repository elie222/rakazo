import type { BotSecretAuthType, BotSecretMetadata, ContactFields } from "../bots/bot-secrets.js";
import {
  cardExpired,
  cardExpiry,
  commandVariableName,
  OneTimeCodeTarget,
  VAULT_ALSO_ON_LIMIT,
} from "../bots/bot-secrets.js";
import { tryParseUrl } from "../text/try-parse-url.js";

/**
 * What people add and filter by in the vault, on every surface. API credentials of every auth type
 * are one "API key"; a command variable is a "variable".
 */
export type VaultKind = "login" | "card" | "contact" | "api_key" | "variable";
export const VAULT_KINDS: readonly VaultKind[] = [
  "login",
  "card",
  "contact",
  "api_key",
  "variable",
];

export function vaultKind(type: BotSecretAuthType): VaultKind {
  if (type === "login" || type === "card" || type === "contact") return type;
  return type === "command" ? "variable" : "api_key";
}

/**
 * The origin a login also fills on, from a site as typed, or undefined when no login could be saved
 * there: as for its own site, an HTTPS address without a user name and never a cloud metadata
 * host, and no wildcard, which never equals the site a page is on. The editors and the server
 * check each other site with this.
 */
export function otherSiteOrigin(site: string): string | undefined {
  if (site.length > 2048) return undefined;
  const url = tryParseUrl(site);
  if (!url) return undefined;
  if (url.username || url.password || url.hostname.includes("*")) return undefined;
  return OneTimeCodeTarget.safeParse({ origin: url.origin }).success ? url.origin : undefined;
}

/** Other sites as typed for a login, or why they can't be saved: too many, or one that can't. */
export function typedOtherSites(text: string): string[] | "too_many" | "invalid" {
  const sites = text.split(/[\s,]+/).filter(Boolean);
  if (sites.length > VAULT_ALSO_ON_LIMIT) return "too_many";
  return sites.every((site) => otherSiteOrigin(site)) ? sites : "invalid";
}

/** A login's other sites as its details show them: each host, or the saved text if it has none. */
export function otherSitesText(sites: readonly string[]): string {
  return sites.map((site) => tryParseUrl(site)?.host || site).join(", ");
}

/** Whether a value being saved is a login carrying an authenticator key. */
export function hasAuthenticatorKey(value: string | undefined): boolean {
  try {
    return Boolean(value && JSON.parse(value)?.otp);
  } catch {
    return false;
  }
}

// A contact isn't secret, so it has no Allow or Block.
export function hasVaultAccess(kind: VaultKind): boolean {
  return kind !== "contact";
}

/** The host a site shows as, without a leading `www.`; the origin itself when it has none. */
export function siteHost(origin: string): string {
  return tryParseUrl(origin)?.host.replace(/^www\./, "") || origin;
}

/**
 * The line under an item's title in a vault list: what tells two of a kind apart at a glance.
 * Empty for an item whose settings can't be read. Each app passes its own words.
 */
export function vaultItemSubtitle(
  item: Pick<BotSecretMetadata, "name" | "origin" | "auth" | "title" | "note" | "preview">,
  words: { apiKey: string; expires: (date: string) => string; expired: (date: string) => string },
  now = new Date(),
): string {
  if (!item.auth) return "";
  const { preview } = item;
  const site = siteHost(item.origin);
  // An item without its own title is already titled by its site, so the site isn't said twice.
  const ownSite = item.title === site ? undefined : site;
  const line = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(" · ");
  switch (vaultKind(item.auth.type)) {
    case "login":
      return line(preview?.username, ownSite);
    case "card":
      return line(
        preview?.card
          ? (cardExpired(preview.card, now) ? words.expired : words.expires)(
              cardExpiry(preview.card),
            )
          : undefined,
        item.note || undefined,
      );
    case "contact": {
      const contact: Partial<ContactFields> = preview?.contact ?? {};
      const address = [contact.line1, contact.city].filter(Boolean).join(", ");
      return [
        contact.name && contact.name !== item.title ? contact.name : undefined,
        address || undefined,
        contact.phone,
        contact.email,
      ]
        .filter(Boolean)
        .slice(0, 2)
        .join(" · ");
    }
    case "api_key":
      return line(words.apiKey, ownSite);
    case "variable":
      return `$${commandVariableName(item.name)}`;
  }
}
