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
  partBytes,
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
/** Parts one save wrote, which a revision can reference together. */
export type PartGroup = { owner: string; parts: Part[] };

const Progress = z.array(z.object({ owner: z.string().regex(REVISION_ID), parts: manifest }));

/**
 * What an unfinished save has stored, so the next one continues instead of starting over. Each
 * recorded part was already read back. The record is unknown to the database, so the sweep
 * removes a forgotten one, and its parts, after a day.
 */
export class SaveProgress {
  private readonly key: string;
  private group: PartGroup;
  private unrecordedBytes = 0;
  private recordedAt = Date.now();
  private writing?: Promise<unknown>;

  private constructor(
    private readonly storage: Storage,
    private readonly stored: StoredHome,
    own: string,
    private readonly earlierKey: string | undefined,
    /** What unfinished saves stored, the largest group first. */
    readonly earlier: readonly PartGroup[],
  ) {
    this.group = { owner: own, parts: [] };
    this.key = `${prefix(stored)}${own}`;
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
    return new SaveProgress(storage, stored, own, earlier?.key, earlier?.groups ?? []);
  }

  /** Adds to an earlier group, which this save then references directly. */
  resume({ owner, parts }: PartGroup) {
    this.group = { owner, parts: [...parts] };
  }

  /** Call only once the part has been read back. */
  add(part: Part) {
    this.group.parts.push(part);
    this.unrecordedBytes += part.bytes ?? 0;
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
    const keys = [this.key, ...(this.earlierKey ? [this.earlierKey] : [])];
    await bestEffort("clear unfinished workspace save", this.storage.delete(keys));
  }

  private async write() {
    this.recordedAt = Date.now();
    const added = this.unrecordedBytes;
    if (added < MIN_RECORD_BYTES) return;
    const { owner } = this.group;
    const parts = [...this.group.parts];
    const listed = new Set(parts.map((part) => part.hash));
    // Keep what this save has not used yet, so stopping early never loses an earlier save's parts.
    const rest = this.earlier
      .filter((group) => group.owner !== owner)
      .map((group) => ({ ...group, parts: group.parts.filter((part) => !listed.has(part.hash)) }))
      .filter((group) => group.parts.length);
    const body = Buffer.from(JSON.stringify([{ owner, parts }, ...rest]));
    await bestEffort(
      "record unfinished workspace save",
      (async () => {
        await this.storage.put(
          this.key,
          sealArtifact(this.stored.key, this.key, compressHome(Readable.from([body]))),
          AbortSignal.timeout(RECORD_TIMEOUT_MS),
        );
        this.unrecordedBytes -= added;
        if (this.earlierKey) await this.storage.delete([this.earlierKey]);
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
): Promise<{ key: string; groups: PartGroup[] } | undefined> {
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
  const groups: PartGroup[] = [];
  for (const { owner, parts } of Progress.parse(await readJson(decodeHome(sealed, signal)))) {
    if (!recent(owner)) continue;
    const owners = { own: owner, base: owner };
    const missing = await missingParts(storage, stored, owners, parts);
    const present = parts.filter((part) => !missing.has(partKey(stored, owners, part)));
    if (present.length) groups.push({ owner, parts: present });
  }
  return { key, groups: groups.sort((a, b) => partBytes(b.parts) - partBytes(a.parts)) };
}
