import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import type {
  AdapterContext,
  ArtifactPut,
  ArtifactStore,
  ArtifactStreamPut,
  ObjectStorage,
} from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import {
  ContentDecryptionError,
  contentEncryptionOf,
  openArtifact,
  sealArtifact,
} from "@rakazo/db";
import {
  MEETING_TRANSCRIPT_STORAGE_PREFIX,
  meetingTranscriptText,
  readMeetingTurns,
} from "../meetings/meeting-transcript.js";
import type { ArtifactKeys } from "./artifacts.js";
import { LocalArtifactStore, readBoundedArtifact } from "./artifacts.js";
import { createObjectStorage } from "./create-object-storage.js";

const OBJECT_ID = /^object:([0-9a-f-]{36})$/;

export function artifactObjectKey(id: string, spaceId: string) {
  const match = OBJECT_ID.exec(id);
  if (!match || !spaceId || spaceId.includes("/") || spaceId.includes("\\"))
    throw new Error("Invalid artifact storage key");
  return `artifacts/${spaceId}/${match[1]}`;
}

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
    await this.storage.put(
      artifactObjectKey(id, context.spaceId),
      sealArtifact(key, id, counted()),
    );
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
      this.storage.get(artifactObjectKey(id, context.spaceId), context.signal),
    )) {
      context.signal.throwIfAborted();
      yield part;
    }
  }

  async get(id: string, context: AdapterContext) {
    const bytes = await buffer(this.getStream(id, context));
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  getBounded(id: string, context: AdapterContext, maxBytes: number) {
    return readBoundedArtifact(this.getStream(id, context), maxBytes, context.signal);
  }

  async remove(id: string, context: AdapterContext) {
    await this.storage.delete([artifactObjectKey(id, context.spaceId)]);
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
