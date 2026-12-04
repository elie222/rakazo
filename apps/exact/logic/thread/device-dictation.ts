import { bestEffort } from "@rakazo/logging/best-effort";
import * as z from "zod";
import type { Sources, Storage } from "../../app.contract.d.ts";
import { Refusal, reply } from "../api/client.ts";

const TRANSCRIPTS = "app:/cache/device-dictation";
const RECORDING = /^app:\/cache\/device-dictation\/[a-f0-9-]+$/;
const TRANSCRIPT_AGE_MS = 10 * 60_000;
const TRANSCRIPT_FILE = /^\d{5}\.jsonl$/;
const speechResult = z.object({
  alternatives: z.array(z.object({ transcript: z.string() })),
});

async function transcript(storage: Storage, folder: string, files: string[]) {
  const results = [];
  for (const name of files) {
    const bytes = await storage.fs.readFile(`${folder}/${name}`);
    for (const row of new TextDecoder().decode(bytes).split("\n")) {
      if (!row.trim()) continue;
      const speech = speechResult.parse(JSON.parse(row));
      results.push(speech.alternatives[0]?.transcript ?? "");
    }
  }
  return results.join(" ").trim();
}

async function transcriptFiles(storage: Storage, folder: string): Promise<string[]> {
  return (await storage.fs.readdir(folder)).filter((file) => TRANSCRIPT_FILE.test(file)).sort();
}

async function removeTranscript(storage: Storage, folder: string, files?: string[]) {
  const kept = files ?? (await transcriptFiles(storage, folder));
  await Promise.all(kept.map((name) => storage.fs.rm(`${folder}/${name}`)));
  await storage.fs.rm(folder);
}

async function clearAbandonedTranscripts(storage: Storage) {
  const cutoff = Date.now() - TRANSCRIPT_AGE_MS;
  for (const name of await storage.fs.readdir(TRANSCRIPTS)) {
    const folder = `${TRANSCRIPTS}/${name}`;
    if (!RECORDING.test(folder)) continue;
    const info = await storage.fs.stat(folder);
    if (!info.isDirectory || info.modifiedMs >= cutoff) continue;
    await removeTranscript(storage, folder);
  }
}

export const deviceDictationSources: Pick<
  Sources,
  "prepareDeviceDictation" | "readDeviceDictation"
> = {
  prepareDeviceDictation: async (_args, _store, storage) => {
    let path = "";
    const { error } = await reply(async () => {
      const folder = `${TRANSCRIPTS}/${crypto.randomUUID()}`;
      await storage.fs.mkdir(TRANSCRIPTS);
      await bestEffort("clear abandoned Exact local dictation", clearAbandonedTranscripts(storage));
      await storage.fs.mkdir(folder);
      path = folder;
    });
    return { path, settings: error ? "voice" : "", error };
  },
  readDeviceDictation: async ([path, discard, failure], _store, storage) => {
    let text = "";
    const { error } = await reply(async () => {
      if (!RECORDING.test(path)) throw new Refusal("Could not read the local transcript.");
      let files: string[] | undefined;
      try {
        if (discard) return;
        if (failure) throw new Refusal(failure);
        files = await transcriptFiles(storage, path);
        text = await transcript(storage, path, files);
      } finally {
        await bestEffort(
          "remove Exact local dictation transcript",
          removeTranscript(storage, path, files),
        );
      }
    });
    return { text, settings: error ? "voice" : "", error };
  },
};
