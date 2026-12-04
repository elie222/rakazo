import { AI_CONSENT_REQUIRED } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { Sources, Storage, Store } from "../../app.contract.d.ts";
import { Refusal, reply, rpc, serverRequest } from "../api/client.ts";
import { toBase64, UPLOAD_MAX_BYTES } from "./attachments.ts";
import { callRecordingContext } from "./voice-call.ts";

const CLIPS = "app:/cache/dictation";
const TRANSCRIPTION_PATH = "/api/voice/transcribe";
const CLIP_MAX_AGE_MS = 10 * 60_000;

async function transcriptionAllowed(store: Store, spaceId: string): Promise<boolean> {
  const consent = await rpc(
    store,
    "aiConsent/status",
    { uses: ["voice"], voiceOperation: "transcribe" },
    { space: spaceId },
  );
  return !consent.recipients.some((item) => item.use === "voice" && !item.allowed);
}

async function removeAbandonedClips(storage: Storage) {
  const cutoff = Date.now() - CLIP_MAX_AGE_MS;
  await Promise.all(
    (await storage.fs.readdir(CLIPS))
      .filter((name) => name.startsWith("clip-"))
      .map(async (name) => {
        const path = `${CLIPS}/${name}`;
        await bestEffort(
          "inspect Exact dictation cache",
          (async () => {
            const stat = await storage.fs.stat(path);
            if (stat.isFile && stat.modifiedMs < cutoff) await storage.fs.rm(path);
          })(),
        );
      }),
  );
}

export const dictationSources: Pick<Sources, "prepareDictation" | "finishDictation"> = {
  prepareDictation: async ([spaceId], store, storage) => {
    let path = "";
    let settings = "";
    const { error } = await reply(async () => {
      if (!spaceId) throw new Refusal("Open a chat to dictate a message.");
      const voice = await rpc(store, "voice/status", {}, { space: spaceId });
      if (!voice.transcribe) {
        settings = "voice";
        throw new Refusal("Connect a transcription provider in Voice settings.");
      }
      if (!(await transcriptionAllowed(store, spaceId))) {
        settings = "ai-data-sharing";
        throw new Refusal(AI_CONSENT_REQUIRED);
      }
      await storage.fs.mkdir(CLIPS);
      await bestEffort("clean Exact dictation cache", removeAbandonedClips(storage));
      path = `${CLIPS}/clip-${crypto.randomUUID()}`;
    });
    return { path, settings, error };
  },
  finishDictation: async ([spaceId, path, mimeType, discard, callId], store, storage) => {
    let text = "";
    let settings = "";
    const { error } = await reply(async () => {
      if (!path.startsWith(`${CLIPS}/clip-`) || path.slice(CLIPS.length + 1).includes("/"))
        throw new Refusal("Could not read the recording.");
      try {
        if (discard) return;
        if (!(await transcriptionAllowed(store, spaceId))) {
          settings = "ai-data-sharing";
          throw new Refusal(AI_CONSENT_REQUIRED);
        }
        const { size } = await storage.fs.stat(path);
        if (size <= 0) return;
        if (size > UPLOAD_MAX_BYTES) throw new Refusal("The recording is too long.");
        const bytes = new Uint8Array(await storage.fs.readFile(path));
        const scope = callId
          ? await callRecordingContext(callId, store, storage)
          : { space: spaceId };
        const response = await serverRequest(
          store,
          TRANSCRIPTION_PATH,
          {
            method: "POST",
            body: { audioBase64: toBase64(bytes), mimeType, callId: callId || undefined },
          },
          { ...scope, timeout: 60_000 },
        );
        const body = (await response.json()) as { text?: unknown; error?: unknown; code?: unknown };
        if (!response.ok) {
          if (body.code === "AI_CONSENT_REQUIRED") settings = "ai-data-sharing";
          throw new Refusal(
            typeof body.error === "string" ? body.error : "Could not transcribe the recording.",
          );
        }
        if (typeof body.text === "string") text = body.text.trim();
      } finally {
        await bestEffort("remove Exact dictation recording", storage.fs.rm(path));
      }
    });
    return { text, settings, error };
  },
};
