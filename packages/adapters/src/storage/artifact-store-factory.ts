import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import type {
  AdapterContext,
  ArtifactPut,
  ArtifactStore,
  ArtifactStreamPut,
  DirectArtifactUpload,
  ObjectStorage,
} from "@rakazo/adapter-kit";
import { DirectUploadError } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import {
  ContentDecryptionError,
  contentEncryptionOf,
  openArtifact,
  sealArtifact,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import {
  MEETING_TRANSCRIPT_STORAGE_PREFIX,
  meetingTranscriptText,
  readMeetingTurns,
} from "../meetings/meeting-transcript.js";
import type { ArtifactKeys } from "./artifacts.js";
import { LocalArtifactStore } from "./artifacts.js";
import { createObjectStorage } from "./create-object-storage.js";

const OBJECT_ID = /^object:([0-9a-f-]{36})$/;
const UPLOAD_ID = /^[0-9a-f-]{36}$/;
/** How long a browser has to send a file after asking for its address. */
const UPLOAD_WINDOW_SECONDS = 60 * 60;
/** The most a direct upload may hold: 200 MiB. */
const DIRECT_UPLOAD_MAX_BYTES = 200 * 1024 * 1024;
/** Unfinished uploads one person may have open at once, counting reservations and arrived files. */
export const DIRECT_UPLOAD_MAX_OPEN = 8;

/** Object contents are always sealed, even when plaintext database writes are enabled. */
export class ObjectArtifactStore implements ArtifactStore {
  constructor(
    private readonly storage: ObjectStorage,
    private readonly keys: ArtifactKeys,
  ) {}

  describe() {
    return {
      id: "object-artifacts",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { stream: true },
    };
  }

  /** Present only when the storage backend can sign uploads and stat staged objects. */
  get directUpload(): DirectArtifactUpload | undefined {
    const storage = this.storage;
    const signUpload = storage.signUpload?.bind(storage);
    const stat = storage.stat?.bind(storage);
    if (!signUpload || !stat) return undefined;
    const stagingKey = (uploadId: string, context: AdapterContext) => {
      if (!UPLOAD_ID.test(uploadId)) throw new DirectUploadError("Unknown upload");
      for (const part of [context.spaceId, context.userId])
        if (!part || part.includes("/") || part.includes("\\"))
          throw new Error("Invalid upload storage key");
      // Scoped to the person, so nobody else can finish an upload they did not start.
      return `uploads/${context.spaceId}/${context.userId}/${uploadId}`;
    };
    const reservationKey = (uploadId: string, context: AdapterContext) =>
      `${stagingKey(uploadId, context)}.reserved`;
    // Drop uploads older than the signing window, then refuse when this person already has enough open.
    const reserveUpload = async (context: AdapterContext) => {
      const prefix = `uploads/${context.spaceId}/${context.userId}/`;
      const cutoff = Date.now() - UPLOAD_WINDOW_SECONDS * 1000;
      const byId = new Map<string, { keys: string[]; newest: number }>();
      for await (const object of storage.list(prefix)) {
        const name = object.key.slice(prefix.length);
        const id = name.endsWith(".reserved") ? name.slice(0, -".reserved".length) : name;
        if (!UPLOAD_ID.test(id)) continue;
        const entry = byId.get(id) ?? { keys: [], newest: 0 };
        entry.keys.push(object.key);
        entry.newest = Math.max(entry.newest, object.lastModified.getTime());
        byId.set(id, entry);
      }
      const stale = [...byId.values()].filter((entry) => entry.newest < cutoff);
      if (stale.length) await storage.delete(stale.flatMap((entry) => entry.keys));
      if (byId.size - stale.length >= DIRECT_UPLOAD_MAX_OPEN)
        throw new DirectUploadError("Too many unfinished uploads. Finish one, then try again.");
    };
    return {
      maxBytes: DIRECT_UPLOAD_MAX_BYTES,
      begin: async (input, context) => {
        context.signal.throwIfAborted();
        if (
          !Number.isSafeInteger(input.size) ||
          input.size <= 0 ||
          input.size > DIRECT_UPLOAD_MAX_BYTES
        )
          throw new DirectUploadError("File size is outside the allowed range");
        await reserveUpload(context);
        const uploadId = randomUUID();
        const reserved = reservationKey(uploadId, context);
        // The size lives with the reservation, so completion can require the file that arrived.
        await storage.put(
          reserved,
          (async function* () {
            yield Buffer.from(String(input.size));
          })(),
        );
        try {
          const signed = await signUpload(stagingKey(uploadId, context), {
            size: input.size,
            contentType: input.mimeType,
            expiresInSeconds: UPLOAD_WINDOW_SECONDS,
          });
          return {
            uploadId,
            ...signed,
            expiresAt: new Date(Date.now() + UPLOAD_WINDOW_SECONDS * 1000).toISOString(),
          };
        } catch (error) {
          await bestEffort("delete unused upload", storage.delete([reserved]));
          throw error;
        }
      },
      finish: async (uploadId, context, options) => {
        context.signal.throwIfAborted();
        const staged = stagingKey(uploadId, context);
        const reserved = reservationKey(uploadId, context);
        const info = await stat(staged);
        if (!info)
          throw new DirectUploadError(
            "The file did not arrive. Try uploading it again.",
            "missing",
          );
        let declared: number;
        try {
          declared = Number((await buffer(storage.get(reserved))).toString());
        } catch {
          declared = Number.NaN;
        }
        const limit = Math.min(options.maxBytes, DIRECT_UPLOAD_MAX_BYTES);
        if (!Number.isSafeInteger(declared) || info.size !== declared || info.size > limit) {
          await storage.delete([staged, reserved]);
          throw new DirectUploadError("The uploaded file is empty or too large");
        }
        const id = `object:${randomUUID()}`;
        const sealedKey = this.key(id, context.spaceId);
        const key = await this.keys.current(context.spaceId);
        const hash = createHash("sha256");
        let size = 0;
        // Read once, sealed as it streams: a large file is never held in memory whole.
        async function* measured() {
          for await (const chunk of storage.get(staged)) {
            size += chunk.byteLength;
            if (size > limit)
              throw new DirectUploadError("The uploaded file is empty or too large");
            hash.update(chunk);
            yield chunk;
          }
          if (size !== declared)
            throw new DirectUploadError("The uploaded file is empty or too large");
        }
        try {
          await storage.put(sealedKey, sealArtifact(key, id, measured()));
        } catch (error) {
          await bestEffort("delete unfinished upload", storage.delete([sealedKey]));
          if (error instanceof DirectUploadError)
            await bestEffort("delete rejected upload", storage.delete([staged, reserved]));
          throw error;
        }
        // A failed delete leaves the staged copy for the signing-window sweep. The sealed file is kept.
        await bestEffort("delete finished upload", storage.delete([staged, reserved]));
        return { id, size, sha256: hash.digest("hex") };
      },
    };
  }

  private key(id: string, spaceId: string) {
    const match = OBJECT_ID.exec(id);
    if (!match || !spaceId || spaceId.includes("/") || spaceId.includes("\\"))
      throw new Error("Invalid artifact storage key");
    return `artifacts/${spaceId}/${match[1]}`;
  }

  put(artifact: ArtifactPut, context: AdapterContext) {
    return this.putStream({ ...artifact, bytes: Readable.from([artifact.bytes]) }, context);
  }

  async putStream(artifact: ArtifactStreamPut, context: AdapterContext) {
    context.signal.throwIfAborted();
    const id = `object:${randomUUID()}`;
    const key = await this.keys.current(context.spaceId);
    let size = 0;
    const counted = async function* () {
      for await (const chunk of artifact.bytes) {
        context.signal.throwIfAborted();
        size += chunk.byteLength;
        yield chunk;
      }
    };
    await this.storage.put(this.key(id, context.spaceId), sealArtifact(key, id, counted()));
    return { id, hash: String(size) };
  }

  async *getStream(id: string, context: AdapterContext): AsyncGenerator<Uint8Array> {
    context.signal.throwIfAborted();
    for await (const part of openArtifact(
      async (keyId) => {
        const key = await this.keys.byId(keyId);
        if (key.spaceId !== context.spaceId)
          throw new ContentDecryptionError("Encrypted artifact belongs to another space");
        return key;
      },
      id,
      this.storage.get(this.key(id, context.spaceId)),
    )) {
      context.signal.throwIfAborted();
      yield part;
    }
  }

  async get(id: string, context: AdapterContext) {
    const bytes = await buffer(this.getStream(id, context));
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  async remove(id: string, context: AdapterContext) {
    await this.storage.delete([this.key(id, context.spaceId)]);
  }
}

/** Explicit storage keys preserve access to pre-existing local files during migration. */
export class DeploymentArtifactStore implements ArtifactStore {
  constructor(
    private readonly local: ArtifactStore,
    private readonly object?: ArtifactStore,
    private readonly prisma?: Pick<PrismaClient, "meetingSession">,
  ) {}
  describe() {
    return (this.object ?? this.local).describe();
  }
  get directUpload() {
    return this.object?.directUpload;
  }
  put(artifact: ArtifactPut, context: AdapterContext) {
    return (this.object ?? this.local).put(artifact, context);
  }
  putStream(artifact: ArtifactStreamPut, context: AdapterContext) {
    return (this.object ?? this.local).putStream(artifact, context);
  }
  async *getStream(id: string, context: AdapterContext): AsyncGenerator<Uint8Array> {
    if (id.startsWith(MEETING_TRANSCRIPT_STORAGE_PREFIX)) yield await this.get(id, context);
    else yield* this.forId(id).getStream(id, context);
  }
  private forId(id: string): ArtifactStore {
    if (!id.startsWith("object:")) return this.local;
    if (!this.object) throw new Error("This artifact requires the configured object storage");
    return this.object;
  }
  async get(id: string, context: AdapterContext) {
    if (id.startsWith(MEETING_TRANSCRIPT_STORAGE_PREFIX)) {
      context.signal.throwIfAborted();
      const meeting = await this.prisma?.meetingSession.findFirst({
        where: {
          id: id.slice(MEETING_TRANSCRIPT_STORAGE_PREFIX.length),
          spaceId: context.spaceId,
          shareTranscript: true,
          status: "ready",
          sharedArtifact: { isNot: null },
        },
        select: { id: true, transcript: true },
      });
      if (meeting?.transcript == null) throw new Error("Meeting transcript is unavailable");
      return Buffer.from(meetingTranscriptText(readMeetingTurns(meeting.id, meeting.transcript)));
    }
    return this.forId(id).get(id, context);
  }
  async getBounded(id: string, context: AdapterContext, maxBytes: number) {
    context.signal.throwIfAborted();
    if (id.startsWith(MEETING_TRANSCRIPT_STORAGE_PREFIX))
      throw new Error("Derived artifacts do not support bounded original reads");
    const store = this.forId(id);
    if (!store.getBounded) throw new Error("Artifact backend does not support bounded reads");
    return store.getBounded(id, context, maxBytes);
  }
  async remove(id: string, context: AdapterContext) {
    // This file is a view of the meeting's transcript, with no separate storage object.
    if (id.startsWith(MEETING_TRANSCRIPT_STORAGE_PREFIX)) return;
    return this.forId(id).remove(id, context);
  }
}

export function createArtifactStore(
  dataDir: string,
  prisma: PrismaClient,
  env: NodeJS.ProcessEnv = process.env,
): ArtifactStore {
  const keys = contentEncryptionOf(prisma)?.ring;
  const local = new LocalArtifactStore(dataDir, keys);
  const storage = createObjectStorage(env);
  if (!storage) return new DeploymentArtifactStore(local, undefined, prisma);
  if (!keys) throw new Error("Storing artifacts in object storage needs content encryption keys");
  return new DeploymentArtifactStore(local, new ObjectArtifactStore(storage, keys), prisma);
}
