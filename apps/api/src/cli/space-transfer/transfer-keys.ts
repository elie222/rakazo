import { timingSafeEqual } from "node:crypto";
import { text } from "node:stream/consumers";
import type { AdapterContext, KeyProvider, SecretStore } from "@rakazo/adapter-kit";
import { EncryptedSecretStore } from "@rakazo/adapters";
import { resolveEncryptionKey } from "@rakazo/core/node/secrets-guard";
import { LocalKeyProvider, masterKeysFromEnv } from "@rakazo/db";
import type { Row } from "./transfer-selection.js";
import { rowNumber, TransferError } from "./transfer-selection.js";
import type { SecretColumn } from "./transfer-tables.js";

/**
 * What the destination seals with: its `ENCRYPTION_KEY` and `ENCRYPTION_MASTER_KEYS`, and the
 * object `keys` left in its storage, so the source can tell whether it sees the same storage.
 */
export type DestinationKeys = { encryptionKey: string; masterKeys: string; storageMarker?: string };

const KEY_CHECK = { recordId: "space-transfer:key-check", value: "rakazo-space-transfer" };
const CONTENT_PREFIX = "rkz1:";

export function destinationKeysFromEnv(env: NodeJS.ProcessEnv): DestinationKeys {
  const keys = {
    encryptionKey: resolveEncryptionKey(env),
    masterKeys: env.ENCRYPTION_MASTER_KEYS ?? "",
  };
  masterKeysFromEnv(asEnv(keys));
  return keys;
}

/** Reads the keys `space-transfer keys` printed, which arrive on stdin and nowhere else. */
export async function readDestinationKeys(input: NodeJS.ReadableStream): Promise<DestinationKeys> {
  let keys: Partial<DestinationKeys>;
  try {
    keys = JSON.parse(await text(input)) as Partial<DestinationKeys>;
  } catch {
    throw new TransferError(
      "Pipe the output of `space-transfer keys` from the destination to stdin",
    );
  }
  if (
    typeof keys.encryptionKey !== "string" ||
    typeof keys.masterKeys !== "string" ||
    !keys.encryptionKey ||
    (keys.storageMarker !== undefined && typeof keys.storageMarker !== "string")
  )
    throw new TransferError(
      "Pipe the output of `space-transfer keys` from the destination to stdin",
    );
  masterKeysFromEnv(asEnv(keys as DestinationKeys));
  return keys as DestinationKeys;
}

function asEnv(keys: DestinationKeys): NodeJS.ProcessEnv {
  return { ENCRYPTION_KEY: keys.encryptionKey, ENCRYPTION_MASTER_KEYS: keys.masterKeys };
}

function context(signal: AbortSignal): AdapterContext {
  return {
    operationId: "space-transfer",
    traceId: "space-transfer",
    spaceId: "",
    userId: "",
    signal,
  };
}

/** Whether a value is sealed with a Space key rather than `ENCRYPTION_KEY`. */
export const sealedWithSpaceKey = (value: string) => value.startsWith(CONTENT_PREFIX);

/** The destination's keys, as import uses them and as export seals for them. */
export class DestinationSeals {
  readonly secrets: EncryptedSecretStore;
  readonly spaceKeys: LocalKeyProvider;
  readonly storageMarker: string | undefined;

  constructor(keys: DestinationKeys) {
    this.storageMarker = keys.storageMarker;
    this.secrets = new EncryptedSecretStore(keys.encryptionKey);
    this.spaceKeys = new LocalKeyProvider(masterKeysFromEnv(asEnv(keys)));
  }

  async keyCheck(signal: AbortSignal): Promise<string> {
    return (
      await this.secrets.put(KEY_CHECK.value, context(signal), { recordId: KEY_CHECK.recordId })
    ).ref;
  }

  async assertKeyCheck(sealed: string): Promise<void> {
    let opened: string | undefined;
    try {
      opened = await this.secrets.load(sealed, KEY_CHECK.recordId);
    } catch {
      opened = undefined;
    }
    if (opened !== KEY_CHECK.value)
      throw new TransferError(
        "This bundle was made for another install's ENCRYPTION_KEY: export again with this install's `space-transfer keys`",
      );
  }

  /** Opens every sealed value and space key of a row, so a row only lands when it is readable. */
  async assertReadable(
    row: Row,
    columns: readonly SecretColumn[] = [],
    rewrap = false,
  ): Promise<void> {
    for (const { column, recordId } of columns) {
      const value = row[column];
      if (typeof value !== "string" || !value || sealedWithSpaceKey(value)) continue;
      await this.secrets.load(value, recordId(row));
    }
    if (rewrap) await this.spaceKeys.unwrap(wrapped(row), keyContext(row));
  }
}

const wrapped = (row: Row) => ({
  masterKeyId: String(row.masterKeyId),
  wrappedKey: String(row.wrappedKey),
});
const keyContext = (row: Row) => ({
  spaceId: String(row.spaceId),
  version: rowNumber(row.version),
});

/** Opens values with the source's keys and seals them again with the destination's. */
export class SealTranslator {
  constructor(
    private readonly source: { secrets: SecretStore; spaceKeys: KeyProvider },
    readonly destination: DestinationSeals,
    private readonly signal: AbortSignal,
  ) {}

  async secret(value: string, recordId: string): Promise<string> {
    if (sealedWithSpaceKey(value)) return value;
    const plaintext = await this.source.secrets.load(value, { recordId, signal: this.signal });
    return (await this.destination.secrets.put(plaintext, context(this.signal), { recordId })).ref;
  }

  async openSpaceKey(row: Row) {
    const context = keyContext(row);
    return {
      id: String(row.id),
      ...context,
      key: await this.source.spaceKeys.unwrap(wrapped(row), context),
    };
  }

  /** The row's space key wrapped by the destination's active master key, checked both ways. */
  async spaceKey(row: Row): Promise<{ masterKeyId: string; wrappedKey: string }> {
    const key = Buffer.from(await this.source.spaceKeys.unwrap(wrapped(row), keyContext(row)));
    try {
      const next = await this.destination.spaceKeys.wrap(key, keyContext(row));
      const back = Buffer.from(await this.destination.spaceKeys.unwrap(next, keyContext(row)));
      if (back.length !== key.length || !timingSafeEqual(back, key))
        throw new TransferError(`Space key ${String(row.id)} did not survive wrapping`);
      return next;
    } finally {
      key.fill(0);
    }
  }
}
