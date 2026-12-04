import { toUtterances } from "@rakazo/core/speech-text";
import {
  readVoiceAudio,
  readVoiceError,
  VOICE_RESPONSE_TIMEOUT_MS,
} from "@rakazo/core/voice-response";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { Sources } from "../../app.contract.d.ts";
import { ApiError, KEPT, Refusal, reply, rpc, serverRequest } from "../api/client.ts";
import { keepMadeBytes } from "./attachments.ts";

const CLIPS = "read-aloud";
const CLIP_PATH = /^app:\/cache\/files\/read-aloud\/[a-f0-9-]+\.(?:mp3|wav|m4a|ogg)$/;
const EXTENSIONS: Record<string, string> = {
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "audio/mp4": "m4a",
  "audio/ogg": "ogg",
};
const CONSENT_MESSAGE = "Review AI data sharing in Account settings before continuing.";

let stoppedThrough = 0;
let active: { version: number; controller: AbortController } | undefined;

export const readAloudSources: Pick<
  Sources,
  "prepareReadAloud" | "renderReadAloud" | "cancelReadAloud" | "removeReadAloud"
> = {
  prepareReadAloud: async ([spaceId, botId, text, version], store) => {
    let utterances: string[] = [];
    let settings = "";
    const { error } = await reply(async () => {
      if (version <= stoppedThrough || (active && version <= active.version)) return;
      active?.controller.abort();
      const controller = new AbortController();
      active = { version, controller };
      const { signal } = controller;
      try {
        const consent = await rpc(
          store,
          "aiConsent/status",
          { uses: ["voice"] },
          { space: spaceId, signal },
        );
        if (consent.recipients.some((recipient) => !recipient.allowed)) {
          settings = "ai-data-sharing";
          throw new Refusal(CONSENT_MESSAGE);
        }
        const plan = await rpc(
          store,
          "voice/prepare",
          { text: "", botId: botId || undefined },
          { space: spaceId, timeout: VOICE_RESPONSE_TIMEOUT_MS, signal },
        );
        if (!plan.ready) {
          settings = "voice";
          throw new Refusal("Connect a provider in Voice settings to read messages aloud.");
        }
        utterances = toUtterances(text);
      } catch (reason) {
        if (reason instanceof ApiError && reason.code === "AI_CONSENT_REQUIRED") {
          settings = "ai-data-sharing";
          throw new Refusal(CONSENT_MESSAGE);
        }
        throw reason;
      }
    });
    return { utterances, error, settings, version };
  },
  renderReadAloud: async ([spaceId, botId, text, version], store, storage) => {
    let path = "";
    let settings = "";
    const { error } = await reply(async () => {
      if (!active || active.version !== version) return;
      const { signal } = active.controller;
      const token = store.get(KEPT.token);
      const response = await serverRequest(
        store,
        "/api/voice/speak",
        { method: "POST", body: { text, botId: botId || undefined } },
        { space: spaceId, timeout: VOICE_RESPONSE_TIMEOUT_MS, signal },
      );
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(VOICE_RESPONSE_TIMEOUT_MS)]);
      if (!response.ok) {
        const body = await readVoiceError(response, deadline);
        if (body.code === "AI_CONSENT_REQUIRED") {
          settings = "ai-data-sharing";
          throw new Refusal(CONSENT_MESSAGE);
        }
        throw new Refusal(body.error || "Could not read the message aloud.");
      }
      const mimeType = response.headers.get("content-type")?.split(";")[0]?.trim() ?? "";
      const extension = EXTENSIONS[mimeType];
      if (!extension) throw new Refusal("Could not play the voice recording.");
      if (signal.aborted || token !== store.get(KEPT.token)) return;
      const name = `${crypto.randomUUID()}.${extension}`;
      const file = await keepMadeBytes(storage, CLIPS, name, () =>
        readVoiceAudio(response, deadline),
      );
      if (file && (signal.aborted || token !== store.get(KEPT.token))) {
        await bestEffort("remove replaced Exact spoken clip", storage.fs.rm(file));
        return;
      }
      path = file;
    });
    return { path, error, settings, version };
  },
  cancelReadAloud: async ([version]) => {
    stoppedThrough = Math.max(stoppedThrough, version);
    if (active && active.version <= stoppedThrough) {
      active.controller.abort();
      active = undefined;
    }
    return { error: "" };
  },
  removeReadAloud: async ([path], _store, storage) => {
    if (CLIP_PATH.test(path)) await bestEffort("remove Exact spoken clip", storage.fs.rm(path));
    return { error: "" };
  },
};
