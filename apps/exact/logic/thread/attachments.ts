import { artifactPreviewKind } from "@rakazo/contracts";
import { inferAttachmentMimeType } from "@rakazo/core/attachment-mime";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { Result, Sources, Storage, Store } from "../../app.contract.d.ts";
import { Refusal, reply, rethrowBake, rpc } from "../api/client.ts";
import { releaseSharedAttachments } from "./shared-attachments.ts";
import { threadTarget } from "./thread-store.ts";

/** Where downloaded pictures are kept so an `image` can show them; emptied at sign-out. */
const PICTURES = "app:/cache/artifacts";
/**
 * Where a file is kept to be saved or shared, one folder per artifact so the copy keeps the
 * file's own name, which the save panel suggests and the share sheet passes on; emptied at sign-out.
 */
const FILES = "app:/cache/files";
const COMPOSER_FILE = /^app:\/cache\/files\/(composer-[a-f0-9-]+)\/[^/]+$/;
/**
 * A native request holds 4 MiB, and a file travels as base64 inside the call's JSON, which is a
 * third larger than the file.
 */
export const UPLOAD_MAX_BYTES = 2_900_000;
const TRANSFER_TIMEOUT_MS = 60_000;
const EXTENSION: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/heic": "heic",
  "image/svg+xml": "svg",
};

/** Pictures this launch has on disk, by artifact. */
const kept = new Map<string, string>();
const writes = new Set<Promise<void>>();
let cacheGeneration = 0;

/** Where an artifact's picture is, or "" until it has been downloaded. */
export function pictureAt(artifactId: string): string {
  return kept.get(artifactId) ?? "";
}

export function toBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let at = 0; at < binary.length; at += 1) bytes[at] = binary.charCodeAt(at);
  return bytes;
}

export function toBase64(bytes: Uint8Array): string {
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
    const path = `${PICTURES}/${artifactId}.${EXTENSION[artifact.mimeType] ?? "img"}`;
    if (await writeToCache(storage, PICTURES, path, toBytes(artifact.contentBase64), generation))
      kept.set(artifactId, path);
  } catch (error) {
    rethrowBake(error);
    // Leave the placeholder visible and retry on the next thread refresh.
  }
}

/**
 * Writes a download unless the cache was emptied since it was asked for, and answers whether it is
 * still kept. Sign-out waits for each write it lets start, so none lands after the cache is emptied.
 */
async function writeToCache(
  storage: Storage,
  folder: string,
  path: string,
  bytes: Uint8Array,
  generation: number,
): Promise<boolean> {
  if (generation !== cacheGeneration) return false;
  const write = (async () => {
    await storage.fs.mkdir(folder);
    await storage.fs.atomicWriteFile(path, bytes);
  })();
  writes.add(write);
  try {
    await write;
  } finally {
    writes.delete(write);
  }
  return generation === cacheGeneration;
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
    [...new Set(artifactIds)].map((artifactId) =>
      keepPicture(store, storage, kind, id, artifactId),
    ),
  );
  return { count: kept.size };
}

/** Removes the kept files whose key starts with `prefix`, such as every copy of a deleted file. */
export async function forgetMadeFiles(storage: Storage, prefix: string): Promise<void> {
  await storage.fs.mkdir(FILES);
  const folders = (await storage.fs.readdir(FILES)).filter((name) => name.startsWith(prefix));
  for (const name of folders) {
    await emptyFolder(storage, `${FILES}/${name}`);
    await storage.fs.rm(`${FILES}/${name}`);
  }
}

/** Removes what a folder holds, and what the folders in it hold: `rm` takes one file or an empty folder. */
async function emptyFolder(storage: Storage, folder: string): Promise<void> {
  await storage.fs.mkdir(folder);
  const removed = await Promise.allSettled(
    (await storage.fs.readdir(folder)).map(async (name) => {
      const path = `${folder}/${name}`;
      if ((await storage.fs.stat(path)).isDirectory) await emptyFolder(storage, path);
      await storage.fs.rm(path);
    }),
  );
  for (const result of removed) {
    if (result.status === "rejected") throw result.reason;
  }
}

export async function forgetPictures(storage: Storage): Promise<void> {
  cacheGeneration += 1;
  kept.clear();
  await Promise.allSettled(writes);
  const failures = (
    await Promise.allSettled([emptyFolder(storage, PICTURES), emptyFolder(storage, FILES)])
  ).flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
  for (const error of failures) rethrowBake(error);
  if (failures.length > 0) console.warn("Could not clear cached pictures and files.", ...failures);
}

/**
 * A file's name as a path segment: no folders, nothing a file address reads as a query or
 * fragment, and never hidden or empty.
 */
function fileName(name: string): string {
  const plain = name
    .replace(/[/\\:#?%]/g, "-")
    .replace(/^\.+/, "")
    .trim();
  return plain || "File";
}

/**
 * Brings a chat's file onto this device and answers where it is, to save or share, or "" when the
 * session ended meanwhile. The server is asked each time, since it decides whether the file is still
 * the person's to open.
 */
export async function keepFile(
  store: Store,
  storage: Storage,
  kind: string,
  id: string,
  artifactId: string,
  name: string,
  previewVideo = false,
): Promise<string> {
  const folder = `${FILES}/${artifactId}`;
  const path = `${folder}/${fileName(name)}`;
  const generation = cacheGeneration;
  const artifact = await rpc(
    store,
    "artifacts/get",
    { ...threadTarget(kind, id), artifactId },
    { timeout: TRANSFER_TIMEOUT_MS },
  );
  if (previewVideo && artifactPreviewKind(artifact.mimeType) !== "video")
    throw new Refusal("This attachment cannot be played as video.");
  return (await writeToCache(storage, folder, path, toBytes(artifact.contentBase64), generation))
    ? path
    : "";
}

/**
 * Keeps bytes made for this session, such as an export or a file to preview, as a file to show,
 * save or share, and answers where it is, or "" when the session ended meanwhile.
 */
export async function keepMadeBytes(
  storage: Storage,
  key: string,
  name: string,
  make: () => Promise<Uint8Array>,
): Promise<string> {
  const folder = `${FILES}/${key}`;
  const path = `${folder}/${fileName(name)}`;
  // Taken before the file is made, so one made for a session that ended meanwhile is not kept.
  const generation = cacheGeneration;
  const bytes = await make();
  return (await writeToCache(storage, folder, path, bytes, generation)) ? path : "";
}

/** Keeps text made for this session as a file, as `keepMadeBytes` does. */
export function keepMadeFile(
  storage: Storage,
  key: string,
  name: string,
  make: () => Promise<string>,
): Promise<string> {
  return keepMadeBytes(storage, key, name, async () => new TextEncoder().encode(await make()));
}

export async function releaseComposerFiles(storage: Storage, paths: string[]) {
  await releaseSharedAttachments(storage, paths);
  await Promise.all(
    paths.map(async (path) => {
      const match = COMPOSER_FILE.exec(path);
      if (!match) return;
      await bestEffort(
        "remove Exact composer attachment",
        storage.fs.rm(path).then(() => storage.fs.rm(`${FILES}/${match[1]}`)),
      );
    }),
  );
}

export const attachmentSources: Pick<
  Sources,
  "stageComposerFiles" | "releaseComposerFiles" | "previewVideoAttachment"
> = {
  previewVideoAttachment: async ([kind, id, artifactId], store, storage) => {
    let path = "";
    const { error } = await reply(async () => {
      path = await keepFile(store, storage, kind, id, artifactId, "Video.mp4", true);
    });
    return { path, error };
  },
  releaseComposerFiles: ([paths], _store, storage) =>
    reply(() => releaseComposerFiles(storage, paths)),
  stageComposerFiles: async ([documents, slots, visit], _store, storage) => {
    const result: Result<"stageComposerFiles"> = { visit, files: [], error: "" };
    for (const document of documents.slice(0, slots)) {
      const { error } = await reply(async () => {
        const name = document.match(/^doc:\/\d+\/([^/]+)$/)?.[1];
        if (!name) throw new Refusal("Could not open the attachment.");
        const info = await storage.fs.stat(document);
        if (!info.isFile) throw new Refusal(`${name} is not a file.`);
        const type = inferAttachmentMimeType(name);
        if (!type) throw new Refusal(`${name} is not a supported attachment.`);
        let size = info.size;
        const path = await keepMadeBytes(
          storage,
          `composer-${crypto.randomUUID()}`,
          name,
          async () => {
            if (info.size > UPLOAD_MAX_BYTES)
              throw new Refusal(`${name} is too large to send from this app.`);
            const bytes = new Uint8Array(await storage.fs.readFile(document));
            if (bytes.length > UPLOAD_MAX_BYTES)
              throw new Refusal(`${name} is too large to send from this app.`);
            size = bytes.length;
            return bytes;
          },
        );
        if (path) result.files.push({ path, name, type, size, width: 0, height: 0, duration: 0 });
      });
      result.error ||= error;
    }
    return result;
  },
};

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
