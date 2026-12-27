import type { SecretStore } from "@rakazo/adapter-kit";
import { containsSecret, looksLikeCredential } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { readCodeModeActivity } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { loadCommandVariables } from "../secrets/vault/vault-commands.js";
import {
  loadLoginPasswordRedactions,
  MIN_REDACTED_HIDDEN_VALUE_EVERY_RUN,
} from "../secrets/vault/vault-redaction.js";
import { isUnreadableVaultValue } from "../secrets/vault/vault-values.js";

type Owner = { spaceId: string; userId: string };
type Script = { code: string; connectorTools?: Record<string, string> };
export type ScriptStore = Pick<SecretStore, "load">;

// The phone gives up on the whole routine history after 8 seconds.
const VAULT_READ_LIMIT_MS = 5_000;

/** The code with its quoted pieces joined and its character escapes read, as running it would. */
function plainCode(code: string): string {
  return code
    .replace(/["'`]\s*\+\s*["'`]/g, "")
    .replace(
      /\\x([\da-f]{2})|\\u([\da-f]{4})|\\u\{([\da-f]+)\}|%([\da-f]{2})|\\([^\w\s])/gi,
      (_match, x, u, point, percent, char) =>
        char ?? String.fromCharCode(Number.parseInt(x ?? u ?? point ?? percent, 16)),
    );
}

/** The code as written, as running it would read it, and its base64 and hex pieces decoded. */
function readingsOf(code: string): string[] {
  const plain = plainCode(code);
  const encoded = [...new Set(plain.match(/[\w+/-]{8,}/g))].map((text) => text.replace(/^0x/i, ""));
  const decoded = (["base64", "hex"] as const).map((encoding) =>
    encoded.map((text) => Buffer.from(text, encoding).toString()).join("\n"),
  );
  return [code, plain, ...decoded];
}

const lettersAndDigits = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

const longEnough = (value: string) => value.length >= MIN_REDACTED_HIDDEN_VALUE_EVERY_RUN;

/**
 * Prepares these values once, to ask of any number of scripts whether one holds a value: as
 * written, joined, escaped, or in base64 or hex. A value split some other way is found by its
 * letters and digits alone, unless those are so few that ordinary code would match them.
 */
export function secretFinder(secrets: string[]): (script: Script) => boolean {
  const bare = secrets.map(lettersAndDigits).filter(longEnough);
  return (script) => {
    const readings = readingsOf(script.code);
    return (
      containsSecret([readings, script.connectorTools ?? null], secrets) ||
      containsSecret(readings.map(lettersAndDigits), bare)
    );
  };
}

/**
 * The values every run of this owner hides, read as a run reads them: a damaged item is logged and
 * left out. Throws while the vault can't be reached, which a run starts without noticing when an
 * outside store keeps the values; after one outage the store is not asked for the other items.
 * A store that needs longer than the limit for all of them counts as out of reach.
 */
export async function savedSecrets(prisma: PrismaClient, store: ScriptStore, owner: Owner) {
  const signal = AbortSignal.timeout(VAULT_READ_LIMIT_MS);
  let outage: unknown;
  const watched: ScriptStore = {
    load: async (ciphertext, context) => {
      if (outage) throw outage;
      const item = typeof context === "string" ? { recordId: context } : context;
      return store.load(ciphertext, { ...item, signal }).catch((error: unknown) => {
        if (!isUnreadableVaultValue(error)) outage = error;
        throw error;
      });
    },
  };
  const [logins, commands] = await Promise.all([
    loadLoginPasswordRedactions(prisma, watched, owner),
    loadCommandVariables(prisma, watched, owner),
  ]);
  if (outage) throw outage;
  return [...logins, ...commands.redactions];
}

/**
 * Shows script sources, each as null when it holds a credential or one of these values, or when
 * they can't be loaded. Short values are left out, as every run leaves them: they would hide
 * ordinary scripts, and what stays visible would tell which value is saved.
 */
export function scriptSource(load: () => Promise<string[]>) {
  let finder: Promise<ReturnType<typeof secretFinder> | undefined> | undefined;
  return async (code: string | null) => {
    if (!code) return null;
    if (readingsOf(code).some(looksLikeCredential)) return null;
    finder ??= bestEffort(
      "script.load_secrets",
      load().then((secrets) => secretFinder(secrets.filter(longEnough))),
    );
    const holdsSecret = await finder;
    return !holdsSecret || holdsSecret({ code }) ? null : code;
  };
}

export async function visibleCodeModeActivity(
  prisma: PrismaClient,
  owner: Owner,
  messageId: string,
  threadId: string,
  load: () => Promise<string[]>,
) {
  const entries = await readCodeModeActivity(prisma, owner, messageId, threadId);
  const disclose = scriptSource(load);
  return Promise.all(
    entries.map(async (entry) => ({ ...entry, source: await disclose(entry.source) })),
  );
}
