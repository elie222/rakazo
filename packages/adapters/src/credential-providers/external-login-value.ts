import type { ExternalLoginReference, LoginField } from "@rakazo/contracts";
import {
  BotSecretAuth,
  encodeExternalLoginReference,
  isExternalLoginValue,
  parseExternalLoginReference,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { NO_AUTHENTICATOR_KEY, PROVIDER_FILL_FAILED } from "./external-login.prompt.js";

/**
 * How saved-login code treats a login whose values live with an external credential provider.
 * Kept free of run-time imports, since bot-secrets.ts calls it; the fill itself is
 * `providerFillFor` in external-login-use.ts, handed in by the page tool.
 */

export type ProviderFillAnswer = { fields: LoginField[] } | { error: string };

type ProviderLoginRequest = {
  name: string;
  /** The site it fills on now, one of `sites`. */
  origin: string;
  /** Every site the login fills on. */
  sites: readonly string[];
  reference: ExternalLoginReference;
};

/** Fetches a provider login's fields for one tool call, or says why nothing is typed. */
export type ProviderFill = (input: ProviderLoginRequest) => Promise<ProviderFillAnswer>;

/** A provider login's current authenticator code, and until when (epoch ms) it is current. */
export type ProviderCodeAnswer = { code: string; validUntil: number } | { error: string };

/** Fetches a provider login's authenticator code for one tool call, or says why nothing is typed. */
export type ProviderCode = (input: ProviderLoginRequest) => Promise<ProviderCodeAnswer>;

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
  at: { origin: string; sites: readonly string[] },
  plaintext: string,
  forms: {
    findLoginField: (fields: readonly LoginField[], name: string) => LoginField | undefined;
    loginFillRedactions: (fields: readonly LoginField[]) => string[];
    passwordRedactionForms: (value: string) => string[];
  },
): Promise<
  | {
      text: string;
      hidden: boolean;
      origin: string;
      redactions: string[];
      label: string;
      labels: string[];
    }
  | { error: string }
  | undefined
> {
  if (!isExternalLoginValueText(plaintext)) return undefined;
  const reference = parseExternalLoginReference(plaintext);
  if (!reference || !input.external) return { error: PROVIDER_FILL_FAILED };
  const loaded = await input.external({ name: input.name, ...at, reference });
  if ("error" in loaded) return loaded;
  const field = forms.findLoginField(loaded.fields, input.field);
  if (!field)
    return {
      error: `This login has no field named ${JSON.stringify(input.field)}. Its fields: ${reference.fields.map((entry) => entry.label).join(", ")}.`,
    };
  return {
    text: field.value,
    hidden: field.hidden,
    label: field.label,
    labels: reference.fields.map((entry) => entry.label),
    origin: at.origin,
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
  at: { origin: string; sites: readonly string[] },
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
  const loaded = await input.externalCode({ name: input.name, ...at, reference });
  if ("error" in loaded) return loaded;
  return {
    text: loaded.code,
    hidden: true,
    origin: at.origin,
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
 * and the provider route never overwrites typed values. `read` reads the saved value the way the
 * vault does: "" when it can no longer be decrypted.
 */
export async function refuseProviderLoginOverwrite(
  existing: { auth: unknown } | null | undefined,
  fromProvider: boolean | undefined,
  read: () => Promise<string>,
): Promise<void> {
  if (!existing) return;
  const type = BotSecretAuth.safeParse(existing.auth).data?.type;
  const isProvider = type === "login" && isExternalLoginValueText(await read());
  // A refusal the person can act on, answered as such (the vault's own refusals are typed alike).
  if (isProvider && !fromProvider)
    throw new ClientError(
      "BAD_REQUEST",
      "This login fills from a credential provider. Change it in its settings.",
    );
  if (!isProvider && fromProvider)
    throw new ClientError("BAD_REQUEST", "A credential with this name already exists.");
}

/**
 * What list_secrets adds for a provider login: where it comes from, its field labels, and whether
 * the provider makes its authenticator codes. `read` reads the saved value the way the vault does.
 */
export async function providerLoginListing(
  auth: unknown,
  read: () => Promise<string>,
): Promise<
  { source: "provider"; fields: string[]; authenticatorCode?: true } | Record<string, never>
> {
  if (BotSecretAuth.safeParse(auth).data?.type !== "login") return {};
  try {
    const plaintext = await read();
    if (!isExternalLoginValueText(plaintext)) return {};
    const reference = parseExternalLoginReference(plaintext);
    return {
      source: "provider",
      fields: reference?.fields.map((field) => field.label) ?? [],
      // As a saved login with a key shows it: fill_code with secret types its code.
      ...(reference?.code && { authenticatorCode: true as const }),
    };
  } catch (error) {
    getLogger().warn("provider login could not be read for its listing", {
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return {};
  }
}
