import { bestEffort } from "@rakazo/logging/best-effort";
import * as z from "zod";
import type { Sources, Storage } from "../../app.contract.d.ts";
import { Refusal, reply } from "../api/client.ts";

import {
  DICTATION_CACHE,
  isDictationTranscript,
  prepareDictationCache,
  removeTranscript,
  transcriptFiles,
} from "./dictation-cache.ts";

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

export const deviceDictationSources: Pick<
  Sources,
  "prepareDeviceDictation" | "readDeviceDictation"
> = {
  prepareDeviceDictation: async (_args, _store, storage) => {
    let path = "";
    const { error } = await reply(async () => {
      const folder = `${DICTATION_CACHE}/transcript-${crypto.randomUUID()}`;
      await prepareDictationCache(storage);
      await storage.fs.mkdir(folder);
      path = folder;
    });
    return { path, settings: error ? "voice" : "", error };
  },
  readDeviceDictation: async ([path, discard, failure], _store, storage) => {
    let text = "";
    const { error } = await reply(async () => {
      if (!isDictationTranscript(path)) throw new Refusal("Could not read the local transcript.");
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
    return { text, settings: error ? "voice" : "", error, retryable: false };
  },
};
