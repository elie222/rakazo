import type { ContentLocation, PrismaClient } from "@rakazo/db";
import {
  ContentDecryptionError,
  ciphertextKeyId,
  contentEncryptionOf,
  decryptText,
  encryptText,
} from "@rakazo/db";

/** The job that holds a text, by its key, and whose text it is: a copy anywhere else fails to open. */
type JobTextPlace = { key: string; owner: string };

const location = ({ key, owner }: JobTextPlace): ContentLocation => ({
  table: "graphile_worker.jobs",
  column: "payload.text",
  rowId: key,
  owner,
});

/**
 * Content for a job's `payload.text`, sealed under its Space's current key, since the job queue's
 * table sits outside content encryption. It stays plaintext only where content encryption is off.
 */
export async function sealJobText(
  prisma: PrismaClient,
  spaceId: string,
  place: JobTextPlace,
  text: string,
): Promise<string> {
  const encryption = contentEncryptionOf(prisma);
  if (!encryption?.ring.encryptWrites) return text;
  return encryptText(await encryption.ring.current(spaceId), location(place), text);
}

/** What `sealJobText` sealed; only a key of the same Space opens it. */
export async function openJobText(
  prisma: PrismaClient,
  spaceId: string,
  place: JobTextPlace,
  text: string,
): Promise<string> {
  const keyId = ciphertextKeyId(text);
  if (!keyId) return text;
  const encryption = contentEncryptionOf(prisma);
  if (!encryption) throw new Error("Job text encryption is unavailable");
  const key = await encryption.ring.byId(keyId);
  if (key.spaceId !== spaceId) {
    throw new ContentDecryptionError("Job text names another Space's key");
  }
  return decryptText(key, location(place), text);
}
