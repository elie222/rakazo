import { AI_CONSENT_REQUIRED } from "@rakazo/contracts";
import { readVoiceError } from "@rakazo/core/voice-response";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { Sources, Store } from "../../app.contract.d.ts";
import { ApiError, Refusal, reply, rpc, serverRequest } from "../api/client.ts";
import { INLINE_UPLOAD_MAX_BYTES, toBase64 } from "./attachments.ts";
import { callRecordingFolder, callRecordingOwner } from "./call-records.ts";
import { DICTATION_CACHE, prepareDictationCache } from "./dictation-cache.ts";
import { callRecordingContext, checkedCall } from "./voice-call.ts";

const TRANSCRIPTION_PATH = "/api/voice/transcribe";
const TRANSCRIPTION_TIMEOUT_MS = 60_000;

async function transcriptionAllowed(store: Store, spaceId: string): Promise<boolean> {
  const consent = await rpc(
    store,
    "aiConsent/status",
    { uses: ["voice"], voiceOperation: "transcribe" },
    { space: spaceId },
  );
  return !consent.recipients.some((item) => item.use === "voice" && !item.allowed);
}

export const dictationSources: Pick<Sources, "prepareDictation" | "finishDictation"> = {
  prepareDictation: async ([spaceId, callId], store, storage) => {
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
      if (callId) {
        const folder = callRecordingFolder(callId);
        if (!folder) throw new Refusal("Could not prepare dictation.");
        await checkedCall(callId, store, storage);
        await storage.fs.mkdir(folder);
        path = `${folder}/audio`;
      } else {
        await prepareDictationCache(storage);
        path = `${DICTATION_CACHE}/clip-${crypto.randomUUID()}`;
      }
    });
    return { path, settings, error };
  },
  finishDictation: async ([spaceId, path, mimeType, discard, callId], store, storage) => {
    let text = "";
    let settings = "";
    let retryable = false;
    const { error } = await reply(async () => {
      const draftClip =
        path.startsWith(`${DICTATION_CACHE}/clip-`) &&
        !path.slice(DICTATION_CACHE.length + 1).includes("/");
      const owner = callRecordingOwner(path);
      const validClip = discard
        ? draftClip || Boolean(owner)
        : callId
          ? callId === owner
          : draftClip;
      if (!validClip) throw new Refusal("Could not read the recording.");
      try {
        if (discard) return;
        if (!(await transcriptionAllowed(store, spaceId))) {
          settings = "ai-data-sharing";
          throw new Refusal(AI_CONSENT_REQUIRED);
        }
        const { size } = await storage.fs.stat(path);
        if (size <= 0) return;
        if (size > INLINE_UPLOAD_MAX_BYTES) throw new Refusal("The recording is too long.");
        const bytes = new Uint8Array(await storage.fs.readFile(path));
        const { language, ...scope } = callId
          ? await callRecordingContext(callId, store, storage)
          : { space: spaceId, language: undefined };
        const response = await serverRequest(
          store,
          TRANSCRIPTION_PATH,
          {
            method: "POST",
            body: { audioBase64: toBase64(bytes), mimeType, callId: callId || undefined, language },
          },
          { ...scope, timeout: TRANSCRIPTION_TIMEOUT_MS },
        );
        if (!response.ok) {
          retryable = Boolean(callId && (response.status === 429 || response.status >= 500));
          const body = await readVoiceError(
            response,
            AbortSignal.timeout(TRANSCRIPTION_TIMEOUT_MS),
          );
          if (body.code === "AI_CONSENT_REQUIRED") {
            settings = "ai-data-sharing";
            retryable = false;
          }
          throw new Refusal(
            typeof body.error === "string" ? body.error : "Could not transcribe the recording.",
          );
        }
        const body = (await response.json()) as { text?: unknown };
        if (typeof body.text === "string") text = body.text.trim();
      } catch (error) {
        if (callId && error instanceof ApiError)
          retryable = error.status === 0 || error.status === 429 || error.status >= 500;
        throw error;
      } finally {
        if (!retryable) await bestEffort("remove Exact dictation recording", storage.fs.rm(path));
      }
    });
    return { text, settings, error, retryable };
  },
};
