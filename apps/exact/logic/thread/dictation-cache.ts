import { bestEffort } from "@rakazo/logging/best-effort";
import type { Storage } from "../../app.contract.d.ts";

export const DICTATION_CACHE = "app:/cache/dictation";
const MAX_ENTRY_AGE_MS = 10 * 60_000;
const TRANSCRIPT_FOLDER = /^transcript-[a-f0-9-]{36}$/;
const TRANSCRIPT_FILE = /^\d{5}\.jsonl$/;

export function isDictationTranscript(path: string): boolean {
  return (
    path.startsWith(`${DICTATION_CACHE}/`) &&
    TRANSCRIPT_FOLDER.test(path.slice(DICTATION_CACHE.length + 1))
  );
}

export async function transcriptFiles(storage: Storage, folder: string): Promise<string[]> {
  return (await storage.fs.readdir(folder)).filter((file) => TRANSCRIPT_FILE.test(file)).sort();
}

export async function removeTranscript(storage: Storage, folder: string, files?: string[]) {
  const kept = files ?? (await transcriptFiles(storage, folder));
  await Promise.all(kept.map((name) => storage.fs.rm(`${folder}/${name}`)));
  await storage.fs.rm(folder);
}

export async function prepareDictationCache(storage: Storage): Promise<void> {
  await storage.fs.mkdir(DICTATION_CACHE);
  await bestEffort("clean Exact dictation cache", removeAbandonedEntries(storage));
}

async function removeAbandonedEntries(storage: Storage): Promise<void> {
  const cutoff = Date.now() - MAX_ENTRY_AGE_MS;
  const entries = (await storage.fs.readdir(DICTATION_CACHE)).filter(
    (name) => name.startsWith("clip-") || TRANSCRIPT_FOLDER.test(name),
  );
  await Promise.all(
    entries.map((name) =>
      bestEffort(
        "inspect Exact dictation cache",
        (async () => {
          const path = `${DICTATION_CACHE}/${name}`;
          const info = await storage.fs.stat(path);
          if (info.modifiedMs >= cutoff) return;
          if (info.isFile && name.startsWith("clip-")) await storage.fs.rm(path);
          if (info.isDirectory && TRANSCRIPT_FOLDER.test(name))
            await removeTranscript(storage, path);
        })(),
      ),
    ),
  );
}
