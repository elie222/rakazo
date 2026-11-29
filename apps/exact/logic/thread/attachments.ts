import type { Storage, Store } from "../../app.contract.d.ts";
import { Refusal, rethrowBake, rpc } from "../api/client.ts";
import { threadTarget } from "./thread-store.ts";

/** Where downloaded pictures are kept so an `image` can show them; emptied at sign-out. */
const PICTURES = "app:/cache/artifacts";
/**
 * A native request holds 4 MiB, and a file travels as base64 inside the call's JSON, which is a
 * third larger than the file.
 */
const UPLOAD_MAX_BYTES = 2_900_000;
const TRANSFER_TIMEOUT_MS = 60_000;
const EXTENSION: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/heic": "heic",
  "image/svg+xml": "svg",
};

/** Pictures this launch has on disk, by artifact; "" for one that could not be read. */
const kept = new Map<string, string>();
const writes = new Set<Promise<void>>();
let cacheGeneration = 0;

/** Where an artifact's picture is, "" when it is not here; `known` says whether it was tried. */
export function pictureAt(artifactId: string): { src: string; known: boolean } {
  return { src: kept.get(artifactId) ?? "", known: kept.has(artifactId) };
}

function toBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let at = 0; at < binary.length; at += 1) bytes[at] = binary.charCodeAt(at);
  return bytes;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  // In pieces, since one call cannot take a whole file's bytes as arguments.
  for (let at = 0; at < bytes.length; at += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
}

async function keepPicture(
  store: Store,
  storage: Storage,
  kind: string,
  id: string,
  artifactId: string,
): Promise<void> {
  if (kept.has(artifactId)) return;
  const generation = cacheGeneration;
  try {
    const artifact = await rpc(
      store,
      "artifacts/get",
      { ...threadTarget(kind, id), artifactId },
      { timeout: TRANSFER_TIMEOUT_MS },
    );
    if (generation !== cacheGeneration) return;
    const path = `${PICTURES}/${artifactId}.${EXTENSION[artifact.mimeType] ?? "img"}`;
    const write = storePicture(storage, path, artifact.contentBase64);
    writes.add(write);
    try {
      await write;
    } finally {
      writes.delete(write);
    }
    if (generation === cacheGeneration) kept.set(artifactId, path);
  } catch (error) {
    rethrowBake(error);
    // One picture that cannot be read leaves the others showing, and is not asked for again.
    if (generation === cacheGeneration) kept.set(artifactId, "");
  }
}

async function storePicture(storage: Storage, path: string, base64: string): Promise<void> {
  await storage.fs.mkdir(PICTURES);
  await storage.fs.atomicWriteFile(path, toBytes(base64));
}

/** Brings a chat's pictures onto this device, where an `image` can show them. */
export async function keepPictures(
  store: Store,
  storage: Storage,
  kind: string,
  id: string,
  artifactIds: string[],
): Promise<{ count: number }> {
  await Promise.all(
    artifactIds.map((artifactId) => keepPicture(store, storage, kind, id, artifactId)),
  );
  return { count: kept.size };
}

export async function forgetPictures(storage: Storage): Promise<void> {
  cacheGeneration += 1;
  kept.clear();
  await Promise.allSettled(writes);
  try {
    await storage.fs.mkdir(PICTURES);
    const files = await storage.fs.readdir(PICTURES);
    const removed = await Promise.allSettled(
      files.map((file) => storage.fs.rm(`${PICTURES}/${file}`)),
    );
    for (const result of removed) {
      if (result.status === "rejected") throw result.reason;
    }
  } catch (error) {
    rethrowBake(error);
    console.warn("Could not clear cached pictures.", error);
  }
}

type PickedFile = { path: string; name: string; type: string };

/** Saves a picked file as an artifact of the chat and answers its id, to send with a message. */
export async function upload(
  store: Store,
  storage: Storage,
  kind: string,
  id: string,
  file: PickedFile,
  clientNonce: string,
): Promise<string> {
  const bytes = new Uint8Array(await storage.fs.readFile(file.path));
  if (bytes.length > UPLOAD_MAX_BYTES)
    throw new Refusal(`${file.name} is too large to send from this app.`);
  const artifact = await rpc(
    store,
    "artifacts/create",
    {
      ...threadTarget(kind, id),
      name: file.name,
      mimeType: file.type || "application/octet-stream",
      contentBase64: toBase64(bytes),
      clientNonce,
    },
    { timeout: TRANSFER_TIMEOUT_MS },
  );
  return artifact.id;
}
