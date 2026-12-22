import { Readable } from "node:stream";
import type { ObjectStorage } from "@rakazo/adapter-kit";
import { openArtifact, sealArtifact } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { z } from "zod";
import { compressHome, decodeHome } from "./home-blocks.js";
import type { Part } from "./home-incremental.js";
import {
  manifest,
  missingParts,
  partKey,
  REVISION_ID,
  readJson,
  revisionTime,
} from "./home-incremental.js";
import type { StoredHome } from "./home-records.js";

/** The sweep deletes unpublished parts after a day, so a save that builds on them must end sooner. */
const RESUME_WITHIN_MS = 20 * 60 * 60_000;
const RECORD_EVERY_MS = 30_000;
/** Less than this is quicker to copy again than to look after. */
const MIN_RECORD_BYTES = 8 * 1024 ** 2;
const RECORD_TIMEOUT_MS = 30_000;

type Storage = Pick<ObjectStorage, "get" | "put" | "list" | "delete">;
type Recorded = { key: string; owner: string; parts: Part[] };

const Progress = z.object({ owner: z.string().regex(REVISION_ID), parts: manifest });

const bytesOf = (parts: Iterable<Part>) => {
  let bytes = 0;
  for (const part of parts) bytes += part.bytes ?? 0;
  return bytes;
};

/**
 * What an unfinished save has stored, so the next one continues instead of starting over. Each
 * recorded part was already read back. The record is unknown to the database, so the sweep
 * removes a forgotten one, and its parts, after a day.
 */
export class SaveProgress {
  private readonly key: string;
  private owner: string;
  private parts: Part[] = [];
  private recordedBytes: number;
  private recordedAt = Date.now();
  private writing?: Promise<unknown>;

  private constructor(
    private readonly storage: Storage,
    private readonly stored: StoredHome,
    own: string,
    readonly earlier: Recorded | undefined,
  ) {
    this.owner = own;
    this.key = `${prefix(stored)}${own}`;
    this.recordedBytes = bytesOf(earlier?.parts ?? []);
  }

  static async open(
    storage: Storage,
    stored: StoredHome,
    own: string,
    { fresh = false, signal }: { fresh?: boolean; signal?: AbortSignal } = {},
  ) {
    const earlier = await bestEffort(
      "read unfinished workspace save",
      findEarlier(storage, stored, fresh, signal),
    );
    signal?.throwIfAborted();
    return new SaveProgress(storage, stored, own, earlier);
  }

  /** Adds to the earlier save's parts, which this save then references directly. */
  resume() {
    if (!this.earlier) throw new Error("No unfinished save to resume");
    this.owner = this.earlier.owner;
    this.parts = [...this.earlier.parts];
  }

  /** Call only once the part has been read back. */
  add(part: Part) {
    this.parts.push(part);
    if (this.writing || Date.now() - this.recordedAt < RECORD_EVERY_MS) return;
    this.writing = this.write().finally(() => {
      this.writing = undefined;
    });
  }

  /** Works after the save was cancelled, which is when it matters most. */
  async record() {
    await this.writing;
    await this.write();
  }

  /** The parts now belong to a published revision, or were not needed. */
  async clear() {
    await this.writing;
    const keys = [this.key, ...(this.earlier ? [this.earlier.key] : [])];
    await bestEffort("clear unfinished workspace save", this.storage.delete(keys));
  }

  private async write() {
    this.recordedAt = Date.now();
    const parts = [...this.parts];
    const bytes = bytesOf(parts);
    // Never replace a record with one that knows less.
    if (bytes < this.recordedBytes + MIN_RECORD_BYTES) return;
    const body = JSON.stringify({ owner: this.owner, parts });
    await bestEffort(
      "record unfinished workspace save",
      (async () => {
        await this.storage.put(
          this.key,
          sealArtifact(this.stored.key, this.key, compressHome(Readable.from([Buffer.from(body)]))),
          AbortSignal.timeout(RECORD_TIMEOUT_MS),
        );
        this.recordedBytes = bytes;
        if (this.earlier) await this.storage.delete([this.earlier.key]);
      })(),
    );
  }
}

/** Beside the revisions but never listed as one; older releases sweep it as an unknown object. */
function prefix(stored: StoredHome) {
  return `homes/${stored.storageId}/partial-`;
}

async function findEarlier(
  storage: Storage,
  stored: StoredHome,
  fresh: boolean,
  signal?: AbortSignal,
): Promise<Recorded | undefined> {
  const keys: string[] = [];
  for await (const object of storage.list(prefix(stored), signal)) keys.push(object.key);
  if (fresh) {
    if (keys.length) await storage.delete(keys);
    return;
  }
  const recent = (id: string) => Date.now() - revisionTime(id) < RESUME_WITHIN_MS;
  const started = (key: string) => key.slice(prefix(stored).length);
  const key = keys
    .filter((name) => REVISION_ID.test(started(name)))
    .sort((a, b) => revisionTime(started(b)) - revisionTime(started(a)))[0];
  if (!key) return;
  const sealed = openArtifact(async () => stored.key, key, storage.get(key, signal));
  const { owner, parts } = Progress.parse(await readJson(decodeHome(sealed, signal)));
  if (!recent(owner)) return;
  const owners = { own: owner, base: owner };
  const missing = await missingParts(storage, stored, owners, parts);
  const present = parts.filter((part) => !missing.has(partKey(stored, owners, part)));
  return present.length ? { key, owner, parts: present } : undefined;
}
