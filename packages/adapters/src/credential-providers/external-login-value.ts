import type { SecretStore } from "@rakazo/adapter-kit";
import type { ExternalLoginReference, LoginField } from "@rakazo/contracts";
import {
  encodeExternalLoginReference,
  isExternalLoginValue,
  parseExternalLoginReference,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";

/**
 * How saved-login code treats a login whose values live with an external credential provider.
 * Kept free of run-time imports, since bot-secrets.ts calls it; the fill itself is
 * `providerFillFor` in external-login-use.ts, handed in by the page tool.
 */

export const PROVIDER_FILL_FAILED =
  "This login could not be loaded from its provider. Ask the user to sign in with request_takeover.";

export type ProviderFillAnswer = { fields: LoginField[] } | { error: string };

type ProviderLoginRequest = {
  name: string;
  row: { id: string; updatedAt: Date };
  origin: string;
  reference: ExternalLoginReference;
};

/** Fetches a provider login's fields for one tool call, or says why nothing is typed. */
export type ProviderFill = (input: ProviderLoginRequest) => Promise<ProviderFillAnswer>;

/** A provider login's current authenticator code, and until when (epoch ms) it is current. */
export type ProviderCodeAnswer = { code: string; validUntil: number } | { error: string };

/** Fetches a provider login's authenticator code for one tool call, or says why nothing is typed. */
export type ProviderCode = (input: ProviderLoginRequest) => Promise<ProviderCodeAnswer>;

export const NO_AUTHENTICATOR_KEY =
  "This login has no authenticator key. Use request_secret with oneTimeCode.";

export function isExternalLoginValueText(plaintext: string): boolean {
  try {
    return isExternalLoginValue(JSON.parse(plaintext));
  } catch {
    return false;
  }
}

/**
 * The fill hook: for a provider login, the field's value from the provider, or why nothing is
 * typed; undefined for any other login. Without the tool call's provider fill nothing is typed.
 */
export async function fillFromCredentialProvider(
  input: { name: string; field: string; external?: ProviderFill },
  row: { id: string; updatedAt: Date },
  origin: string,
  plaintext: string,
  forms: {
    findLoginField: (fields: readonly LoginField[], name: string) => LoginField | undefined;
    loginFillRedactions: (fields: readonly LoginField[]) => string[];
    passwordRedactionForms: (value: string) => string[];
  },
): Promise<
  | { text: string; hidden: boolean; origin: string; redactions: string[] }
  | { error: string }
  | undefined
> {
  if (!isExternalLoginValueText(plaintext)) return undefined;
  const reference = parseExternalLoginReference(plaintext);
  if (!reference || !input.external) return { error: PROVIDER_FILL_FAILED };
  const loaded = await input.external({ name: input.name, row, origin, reference });
  if ("error" in loaded) return loaded;
  const field = forms.findLoginField(loaded.fields, input.field);
  if (!field)
    return {
      error: `This login has no field named ${JSON.stringify(input.field)}. Its fields: ${reference.fields.map((entry) => entry.label).join(", ")}.`,
    };
  return {
    text: field.value,
    hidden: field.hidden,
    origin,
    redactions: [
      ...new Set([
        ...forms.loginFillRedactions(loaded.fields),
        ...loaded.fields
          .filter((entry) => entry.hidden)
          .flatMap((entry) => forms.passwordRedactionForms(entry.value)),
      ]),
    ],
  };
}

/**
 * The code hook: for a provider login, its current authenticator code from the provider, or why
 * nothing is typed; undefined for any other login. The provider keeps the key, so only the code
 * reaches the run.
 */
export async function codeFromCredentialProvider(
  input: { name: string; externalCode?: ProviderCode },
  row: { id: string; updatedAt: Date },
  origin: string,
  plaintext: string,
  oneTimeCodeRedactions: (code: string) => string[],
): Promise<
  | { text: string; hidden: true; origin: string; redactions: string[]; codeEnds: number }
  | { error: string }
  | undefined
> {
  if (!isExternalLoginValueText(plaintext)) return undefined;
  const reference = parseExternalLoginReference(plaintext);
  if (!reference || !input.externalCode) return { error: PROVIDER_FILL_FAILED };
  if (!reference.code) return { error: NO_AUTHENTICATOR_KEY };
  const loaded = await input.externalCode({ name: input.name, row, origin, reference });
  if ("error" in loaded) return loaded;
  return {
    text: loaded.code,
    hidden: true,
    origin,
    redactions: oneTimeCodeRedactions(loaded.code),
    codeEnds: loaded.validUntil,
  };
}

/**
 * The stored value of a provider login, from the provider route only. Anything else that saves a
 * login sends typed values, which a provider login never holds.
 */
export function canonicalProviderLoginValue(plaintext: string): string {
  const reference = parseExternalLoginReference(plaintext);
  if (!reference) throw new ClientError("BAD_REQUEST", "Invalid login");
  return encodeExternalLoginReference(reference);
}

/**
 * Keeps a provider login and a typed login from replacing each other under one name: the vault
 * editor, a bot's "Save to vault" card or a generated login never overwrite a provider login,
 * and the provider route never overwrites typed values.
 */
export async function refuseProviderLoginOverwrite(
  secretStore: Pick<SecretStore, "load">,
  existing: { id: string; ciphertext: string; auth: unknown } | null | undefined,
  fromProvider: boolean | undefined,
  /** Reads the saved value the way the vault does: "" when it can no longer be decrypted. */
  read?: () => Promise<string>,
): Promise<void> {
  if (!existing) return;
  const type = (existing.auth as { type?: unknown } | null)?.type;
  const isProvider =
    type === "login" &&
    isExternalLoginValueText(
      read ? await read() : await secretStore.load(existing.ciphertext, existing.id),
    );
  // A refusal the person can act on, answered as such (the vault's own refusals are typed alike).
  if (isProvider && !fromProvider)
    throw new ClientError(
      "BAD_REQUEST",
      "Invalid credential destination — this login fills from a credential provider. Change it in its settings.",
    );
  if (!isProvider && fromProvider)
    throw new ClientError(
      "BAD_REQUEST",
      "Invalid credential destination — a credential with this name already exists.",
    );
}

/**
 * What list_secrets adds for a provider login: where it comes from, its field labels, and whether
 * the provider makes its authenticator codes.
 */
export async function providerLoginListing(
  secretStore: Pick<SecretStore, "load">,
  row: { id: string; ciphertext: string; auth: unknown },
): Promise<
  { source: "provider"; fields: string[]; authenticatorCode?: true } | Record<string, never>
> {
  if ((row.auth as { type?: unknown } | null)?.type !== "login") return {};
  try {
    const plaintext = await secretStore.load(row.ciphertext, row.id);
    if (!isExternalLoginValueText(plaintext)) return {};
    const reference = parseExternalLoginReference(plaintext);
    return {
      source: "provider",
      fields: reference?.fields.map((field) => field.label) ?? [],
      // As a saved login with a key shows it: fill_code with secret types its code.
      ...(reference?.code && { authenticatorCode: true as const }),
    };
  } catch {
    return {};
  }
}
