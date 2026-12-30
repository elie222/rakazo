import { oc } from "@orpc/contract";
import * as z from "zod";
import type { SettingsScope } from "../settings-scope.js";
import { settingsScopeInput } from "../settings-scope.js";
import { tryParseUrl } from "../text/try-parse-url.js";

/**
 * Saved logins whose values live with an external credential provider: a gateway the deployment
 * names, which signs and encrypts every answer (protocol in docs/external-credentials.md). The
 * vault keeps only a reference to the provider's item, so the values are fetched for one fill and
 * never stored. Nothing here imports bot-secrets.ts, which reads references through this module.
 */

/** The code a sync answers with when the provider could not be read. */
export const PROVIDER_UNREACHABLE = "PROVIDER_UNREACHABLE";
/** Connections a person may keep at once. */
export const CREDENTIAL_PROVIDER_LIMIT = 2;
/** A provider's item id: opaque, in whatever form the password manager behind it uses. */
export const ProviderItemId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
/** A connection id as the pairing string and the protocol carry it. */
export const ProviderConnectionId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

const ProviderFieldLabel = z.string().trim().min(1).max(64);
/** A field of a provider item: its label, and whether it is typed only into a password field. */
export const ProviderField = z.object({ label: ProviderFieldLabel, hidden: z.boolean() }).strict();
export type ProviderField = z.infer<typeof ProviderField>;
const ProviderFields = z
  .array(ProviderField)
  .min(1)
  .max(8)
  .refine(
    (fields) => new Set(fields.map((field) => field.label.toLowerCase())).size === fields.length,
    "Field labels must differ",
  );

/** What a vault login holds instead of values: which provider item to fetch, and how to type it. */
export const ExternalLoginReference = z
  .object({
    v: z.literal(1),
    connection: ProviderConnectionId,
    item: ProviderItemId,
    fields: ProviderFields,
    /** The provider makes this login's authenticator codes; its key never leaves the provider. */
    code: z.literal(true).optional(),
    /** Made from the provider's item list, which removes it with its item; never one a person saved. */
    auto: z.literal(true).optional(),
  })
  .strict();
export type ExternalLoginReference = z.infer<typeof ExternalLoginReference>;

/**
 * Whether a decoded login value is a provider reference. Any object with an `external` key counts,
 * so a malformed reference is never read as typed fields.
 */
export function isExternalLoginValue(value: unknown): boolean {
  return typeof value === "object" && value !== null && "external" in value;
}

/** The reference a stored login value holds, or undefined for any other value. */
export function parseExternalLoginReference(plaintext: string): ExternalLoginReference | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext);
  } catch {
    return undefined;
  }
  if (!isExternalLoginValue(parsed)) return undefined;
  const reference = ExternalLoginReference.safeParse((parsed as { external: unknown }).external);
  return reference.success ? reference.data : undefined;
}

export function encodeExternalLoginReference(reference: ExternalLoginReference): string {
  return JSON.stringify({ external: ExternalLoginReference.parse(reference) });
}

/** One login the provider offers: never a value. */
export const ProviderCatalogItem = z.object({
  id: ProviderItemId,
  title: z.string().max(200),
  urls: z.array(z.string().max(2048)).max(20),
  fields: ProviderFields,
  revision: z.number().int().nonnegative(),
  /** The provider makes authenticator codes for it. */
  code: z.literal(true).optional(),
});
export type ProviderCatalogItem = z.infer<typeof ProviderCatalogItem>;

/** A provider item's HTTPS sites, as origins, each once, in the item's order. */
export function itemHttpsSites(urls: readonly string[]): string[] {
  const sites = urls.flatMap((url) => {
    const parsed = tryParseUrl(url);
    return parsed?.protocol === "https:" ? [parsed.origin] : [];
  });
  return [...new Set(sites)];
}

/** Before sharing, the provider lists only collection names. A grant is read-only. */
const Collection = z.object({ id: ProviderItemId, name: z.string().trim().min(1).max(200) });
const CollectionBots = z.union([
  z.literal("any"),
  z
    .array(ProviderItemId)
    .min(1)
    .max(100)
    .transform((ids) => [...new Set(ids)].sort()),
]);
export const ProviderSharing = z.union([
  z.object({ choices: z.array(Collection).max(500) }).strict(),
  z.object({ selected: Collection, bots: CollectionBots }).strict(),
]);
export type ProviderSharing = z.infer<typeof ProviderSharing>;
const ProviderGrant = z.object({ collectionId: ProviderItemId, bots: CollectionBots }).strict();
export type ProviderGrant = z.infer<typeof ProviderGrant>;

export const CredentialProviderConnection = z.object({
  id: ProviderConnectionId,
  label: z.string(),
  origin: z.string(),
  /** A pairing string was made; the provider may still not have it. */
  paired: z.boolean(),
  tokenAuth: z.literal(true).optional(),
  initialSyncFailed: z.literal(true).optional(),
  /** The deployment still names this provider for this person; fills fail closed otherwise. */
  allowed: z.boolean(),
  createdAt: z.string(),
  syncedAt: z.string().nullable(),
  sharing: ProviderSharing.optional(),
  items: z.array(ProviderCatalogItem),
});
export type CredentialProviderConnection = z.infer<typeof CredentialProviderConnection>;

/** Shared collections belong to the account vault, and offer logins only after a grant. */
export function providerLoginSources(
  connections: CredentialProviderConnection[],
  scope: SettingsScope,
) {
  return connections.filter(
    ({ allowed, paired, sharing }) =>
      allowed && paired && (!sharing || (scope === "account" && "selected" in sharing)),
  );
}

/** Whether a sync failed because a paired provider that was never read did not answer. */
export function neverAnswered(
  connection: Pick<CredentialProviderConnection, "paired" | "syncedAt" | "tokenAuth">,
  error: unknown,
): boolean {
  return (
    !connection.tokenAuth &&
    connection.paired &&
    !connection.syncedAt &&
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === PROVIDER_UNREACHABLE
  );
}

export const CredentialProvidersStatus = z.object({
  /** The deployment names a provider for this person; otherwise the feature is hidden. */
  available: z.boolean(),
  /** Provider addresses this person may connect. */
  origins: z.array(z.string()),
  tokenProviders: z.array(z.object({ id: z.string(), label: z.string() })).optional(),
  connections: z.array(CredentialProviderConnection),
});
export type CredentialProvidersStatus = z.infer<typeof CredentialProvidersStatus>;

/** A vault login that fills from a provider. */
export const ProviderLogin = z.object({
  name: z.string(),
  title: z.string(),
  note: z.string(),
  site: z.string(),
  connectionId: z.string(),
  itemId: z.string(),
  fields: z.array(ProviderField),
  updatedAt: z.string(),
});
export type ProviderLogin = z.infer<typeof ProviderLogin>;

/** A new provider login, or (with `name`) a change to one: only its title or note. */
export const ProviderLoginInput = settingsScopeInput.extend({
  name: z
    .string()
    .regex(/^[a-z][a-z0-9_-]{0,63}$/)
    .optional(),
  connectionId: ProviderConnectionId.optional(),
  itemId: ProviderItemId.optional(),
  /** One of the item's HTTPS sites. */
  site: z.string().max(2048).optional(),
  title: z.string().trim().max(120).optional(),
  note: z.string().trim().max(200).optional(),
});
export type ProviderLoginInput = z.infer<typeof ProviderLoginInput>;

export const ProviderConnectInput = z.union([
  z.object({ label: z.string().trim().min(1).max(64), origin: z.string().max(2048) }).strict(),
  z.object({ origin: z.string().max(64), token: z.string().trim().min(1).max(8192) }).strict(),
]);
export type ProviderConnectInput = z.infer<typeof ProviderConnectInput>;

const connectionInput = z.object({ connectionId: ProviderConnectionId }).strict();
const ok = z.object({ ok: z.literal(true) });

/**
 * Credential provider settings. `createPairing` needs a recent identity confirmation on this
 * session (IDENTITY_CONFIRMATION_REQUIRED) and tells the account about the change.
 */
export const credentialProvidersContract = {
  status: oc.output(CredentialProvidersStatus),
  connect: oc.input(ProviderConnectInput).output(CredentialProviderConnection),
  /** Makes a new key; the string is returned once, for the provider's pair command. */
  createPairing: oc.input(connectionInput).output(z.object({ pairing: z.string() })),
  /** Reads the provider's items again. */
  sync: oc
    .input(connectionInput.extend({ grant: ProviderGrant.optional() }))
    .output(CredentialProviderConnection),
  /** Forgets the connection and its items; its logins stop filling. */
  disconnect: oc.input(connectionInput).output(ok),
  logins: oc.input(settingsScopeInput.optional()).output(z.array(ProviderLogin)),
  saveLogin: oc.input(ProviderLoginInput).output(ProviderLogin),
};
