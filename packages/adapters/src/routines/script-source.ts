import type { SecretStore } from "@rakazo/adapter-kit";
import { BotSecretAuth, decodeCardSecret, decodeLoginSecret } from "@rakazo/contracts";
import {
  containsRandomToken,
  containsSecret,
  looksLikeCredential,
  mapConcurrent,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { readCodeModeActivity } from "@rakazo/db";
import { VAULT_UNLOCK_CONCURRENCY, vaultFields, vaultRow } from "../secrets/vault/vault-access.js";
import {
  apiKeyRedactionForms,
  authenticatorKeyRedactionForms,
  cardRedactionForms,
  MIN_REDACTED_HIDDEN_VALUE_EVERY_RUN,
  openForRedaction,
  passwordRedactionForms,
} from "../secrets/vault/vault-redaction.js";

type Owner = { spaceId: string; userId: string };
export type ScriptStore = Pick<SecretStore, "load">;

/** The code with its character escapes read and its quoted pieces joined, as running it would. */
function plainCode(code: string): string {
  return code
    .replace(
      /\\x([\da-f]{2})|\\u([\da-f]{4})|\\u\{([\da-f]+)\}|%([\da-f]{2})/gi,
      (_match, ...hex: (string | undefined)[]) =>
        String.fromCharCode(Number.parseInt(hex.slice(0, 4).find(Boolean) ?? "", 16)),
    )
    .replace(/["'`]\s*\+\s*["'`]/g, "");
}

const lettersAndDigits = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/**
 * Whether a script holds one of these values: as written, in `plainCode`, or by its letters and
 * digits alone, which finds one split up some other way or encoded. A short value would match
 * ordinary code by those, so it is left out there.
 */
export function scriptHoldsSecret(
  script: { code: string; connectorTools?: Record<string, string> },
  secrets: string[],
): boolean {
  const plain = plainCode(script.code);
  if (containsSecret([script, plain], secrets)) return true;
  const encoded = plain.match(/[\w+/-]{8,}/g) ?? [];
  const readings = [
    script.code,
    plain,
    ...encoded.flatMap((text) => [
      Buffer.from(text, "base64").toString(),
      Buffer.from(text, "hex").toString(),
    ]),
  ];
  return containsSecret(
    readings.map(lettersAndDigits),
    secrets
      .map(lettersAndDigits)
      .filter((value) => value.length >= MIN_REDACTED_HIDDEN_VALUE_EVERY_RUN),
  );
}

/**
 * Every secret in the owner's vault, whatever its length, in the forms a script could hold it.
 * Throws when one can't be read, since a script can't be checked against it.
 */
async function vaultSecretForms(prisma: PrismaClient, store: ScriptStore, owner: Owner) {
  const rows = await prisma.vaultCredential.findMany({
    where: await vaultFields(prisma, owner),
    select: { ...vaultRow, name: true, origin: true, auth: true },
  });
  const values = await mapConcurrent(rows, VAULT_UNLOCK_CONCURRENCY, async (row) => {
    const auth = BotSecretAuth.parse(row.auth);
    // The bot reads contacts, so they are no secret.
    if (auth.type === "contact") return [];
    const value = await openForRedaction(prisma, store, row);
    if (auth.type === "command") return [value];
    if (auth.type === "card") {
      const { number, cvc = "" } = decodeCardSecret(value);
      return [...cardRedactionForms(number), cvc];
    }
    if (auth.type !== "login") return apiKeyRedactionForms({ ...row, auth }, value);
    // A login kept with an outside provider has no fields here. The run that types it hides its
    // values first, and saves no script that holds one.
    const { fields, otp = "" } = decodeLoginSecret(value);
    return [...fields.map((field) => field.value), ...authenticatorKeyRedactionForms(otp)];
  });
  return [...new Set(values.flat().filter(Boolean).flatMap(passwordRedactionForms))];
}

/** Shows a script's source to its owner, or null when it holds a secret or can't be checked. */
export function scriptSource(prisma: PrismaClient, store: ScriptStore, owner: Owner) {
  let vault: Promise<string[]> | undefined;
  return async (code: string | null) => {
    if (!code) return null;
    for (const text of [code, plainCode(code)])
      if (looksLikeCredential(text) || containsRandomToken(text)) return null;
    try {
      vault ??= vaultSecretForms(prisma, store, owner);
      return scriptHoldsSecret({ code }, await vault) ? null : code;
    } catch {
      return null;
    }
  };
}

export async function visibleCodeModeActivity(
  prisma: PrismaClient,
  store: ScriptStore,
  owner: Owner,
  messageId: string,
  threadId: string,
) {
  const entries = await readCodeModeActivity(prisma, owner, messageId, threadId);
  const disclose = scriptSource(prisma, store, owner);
  return Promise.all(
    entries.map(async (entry) => ({ ...entry, source: await disclose(entry.source) })),
  );
}
