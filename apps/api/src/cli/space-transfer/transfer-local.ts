import { randomBytes, randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import path from "node:path";
import {
  assertLocalArtifactLocation,
  exportLocalHome,
  LocalArtifactStore,
  workspaceSaveLimits,
} from "@rakazo/adapters";
import type { DataKey } from "@rakazo/db";
import { createRowId, sealArtifact } from "@rakazo/db";
import type { BundleWriter } from "./transfer-bundle.js";
import type { SealTranslator } from "./transfer-keys.js";
import type { Row } from "./transfer-selection.js";
import { rowNumber, TransferError } from "./transfer-selection.js";

/** Only rehearsal bundles can contain files that have no source object or deletion receipt. */
export class LocalRehearsal {
  private readonly keys = new Map<string, Row>();
  private readonly latest = new Map<string, Row>();
  private readonly current = new Map<string, DataKey>();
  private readonly homes = new Map<string, string>();
  private readonly artifacts = new Map<string, string>();
  private readonly objects = new Map<string, AsyncIterable<Uint8Array>>();
  readonly newKeys: Row[] = [];

  constructor(
    private readonly dataDir: string,
    private readonly seals: SealTranslator,
    private readonly signal: AbortSignal,
  ) {}

  spaceKey(row: Row) {
    this.keys.set(String(row.id), row);
    const spaceId = String(row.spaceId);
    const previous = this.latest.get(spaceId);
    if (!previous || rowNumber(previous.version) < rowNumber(row.version))
      this.latest.set(spaceId, row);
  }

  home(id: string, directory: string) {
    this.homes.set(id, directory);
  }

  private async key(spaceId: string) {
    const cached = this.current.get(spaceId);
    if (cached) return cached;
    const row = this.latest.get(spaceId);
    const key = row
      ? await this.seals.openSpaceKey(row)
      : { id: createRowId(), spaceId, version: 1, key: randomBytes(32) };
    // A plaintext install may never have needed a Space key. Create it only in the bundle.
    if (!row) {
      const wrapped = await this.seals.destination.spaceKeys.wrap(key.key, {
        spaceId,
        version: key.version,
      });
      this.newKeys.push({
        id: key.id,
        spaceId,
        version: key.version,
        ...wrapped,
        createdAt: new Date().toISOString(),
      });
    }
    this.current.set(spaceId, key);
    return key;
  }

  async translate(table: string, row: Row) {
    const spaceId = String(row.spaceId);
    if (table === "computers") {
      const directory = this.homes.get(String(row.id));
      if (!directory) return false;
      const home = exportLocalHome(
        directory,
        String(row.id),
        await this.key(spaceId),
        workspaceSaveLimits(process.env),
      );
      Object.assign(row, home.columns);
      this.objects.set(home.path, home.body);
    } else if (table === "artifacts" || table === "page_images") {
      const id = String(row.storageKey);
      const uuid = this.artifacts.get(`${spaceId}/${id}`);
      if (!uuid) return false;
      row.storageKey = `object:${uuid}`;
      const object = `artifacts/${spaceId}/${uuid}`;
      if (!this.objects.has(object)) {
        const key = await this.key(spaceId);
        this.objects.set(object, sealArtifact(key, String(row.storageKey), this.read(spaceId, id)));
      }
    } else return false;
    return true;
  }

  artifact(spaceId: string, id: string) {
    assertLocalArtifactLocation(spaceId, id);
    const name = `${spaceId}/${id}`;
    if (!this.artifacts.has(name)) this.artifacts.set(name, randomUUID());
  }

  private async *read(spaceId: string, id: string) {
    const dir = path.join(this.dataDir, "artifacts", spaceId);
    if (!(await lstat(dir)).isDirectory() || !(await lstat(path.join(dir, id))).isFile())
      throw new TransferError("Invalid local artifact");
    const local = new LocalArtifactStore(this.dataDir, {
      encryptWrites: false,
      current: () => this.key(spaceId),
      byId: async (keyId) => {
        const current = this.current.get(spaceId);
        if (current?.id === keyId) return current;
        const row = this.keys.get(keyId);
        if (row?.spaceId !== spaceId)
          throw new TransferError("Missing Space key for local artifact");
        return this.seals.openSpaceKey(row);
      },
    });
    yield* local.getStream(id, {
      spaceId,
      userId: "",
      operationId: "space-transfer",
      traceId: "space-transfer",
      signal: this.signal,
    });
  }

  async write(writer: BundleWriter) {
    for (const [key, body] of this.objects) {
      this.signal.throwIfAborted();
      await writer.object(key, body);
    }
  }
}
