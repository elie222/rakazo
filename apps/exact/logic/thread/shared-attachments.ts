import { ATTACHMENT_MAX_COUNT } from "@rakazo/contracts";
import { inferAttachmentMimeType } from "@rakazo/core/attachment-mime";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { Storage } from "../../app.contract.d.ts";

const FILES = "app:/data/shared-attachments";
const NATIVE_FILE = /^app:\/tmp\/shared\/[0-9]+-[0-9]+\.[^/]+$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const KEPT_FILE =
  /^app:\/data\/shared-attachments\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}-[0-9]+$/;

export type SharedAttachment = { path: string; name: string; type: string };

export function isSharedAttachmentPath(path: string): boolean {
  return KEPT_FILE.test(path);
}

export function isNativeShareId(id: string): boolean {
  return UUID.test(id);
}

export function readSharedAttachments(stored: unknown): SharedAttachment[] {
  if (!Array.isArray(stored)) return [];
  return stored.slice(0, ATTACHMENT_MAX_COUNT).flatMap((file) => {
    if (
      typeof file?.path !== "string" ||
      !isSharedAttachmentPath(file.path) ||
      typeof file.name !== "string" ||
      typeof file.type !== "string"
    )
      return [];
    const type = inferAttachmentMimeType(file.name, file.type);
    return type ? [{ path: file.path, name: file.name, type }] : [];
  });
}

export async function releaseSharedAttachments(storage: Storage, paths: string[]): Promise<void> {
  await Promise.all(
    paths
      .filter(isSharedAttachmentPath)
      .map((path) => bestEffort("remove Exact shared attachment", storage.fs.rm(path))),
  );
}

export async function recoverSharedAttachments(
  storage: Storage,
  paths: string[],
): Promise<Set<string>> {
  let entries: string[];
  try {
    entries = await storage.fs.readdir(FILES);
  } catch (error) {
    if ((error as { code?: string } | null)?.code === "ENOENT") return new Set();
    throw error;
  }
  const present = new Set(entries.map((name) => `${FILES}/${name}`).filter(isSharedAttachmentPath));
  const kept = new Set(paths);
  await releaseSharedAttachments(
    storage,
    [...present].filter((path) => !kept.has(path)),
  );
  return present;
}

/** Save the SDK's temporary files before acknowledging the share that owns them. */
export async function keepSharedAttachments(
  storage: Storage,
  id: string,
  incoming: readonly SharedAttachment[],
  maxBytes: number,
): Promise<SharedAttachment[]> {
  const files: SharedAttachment[] = [];
  if (!isNativeShareId(id) || !incoming.length) return files;
  await storage.fs.mkdir(FILES);
  try {
    for (const file of incoming) {
      if (files.length === ATTACHMENT_MAX_COUNT) break;
      const type = inferAttachmentMimeType(file.name, file.type);
      if (!type || !NATIVE_FILE.test(file.path)) continue;
      let bytes: Uint8Array;
      try {
        const { isFile, size } = await storage.fs.stat(file.path);
        if (!isFile || !Number.isSafeInteger(size) || size < 0 || size > maxBytes) continue;
        bytes = new Uint8Array(await storage.fs.readFile(file.path));
      } catch (error) {
        const code = (error as { code?: string } | null)?.code;
        if (code === "ENOENT" || code === "EACCES") continue;
        throw error;
      }
      if (bytes.byteLength > maxBytes) continue;
      const path = `${FILES}/${id}-${files.length}`;
      await storage.fs.atomicWriteFile(path, bytes);
      files.push({ path, name: file.name, type });
    }
    return files;
  } catch (error) {
    await releaseSharedAttachments(
      storage,
      files.map((file) => file.path),
    );
    throw error;
  }
}
