import { SettingsScopeSchema } from "@rakazo/contracts";
import { nextAutoSpeakAction } from "@rakazo/core/call-client";
import { toUtterances } from "@rakazo/core/speech-text";
import { isNoveltyVoice, pickUnusedVoice } from "@rakazo/core/voice-assignment";
import {
  readVoiceAudio,
  readVoiceError,
  VOICE_RESPONSE_TIMEOUT_MS,
} from "@rakazo/core/voice-response";
import { bestEffort } from "@rakazo/logging/best-effort";
import { z } from "zod";
import type { Sources, Store } from "../../app.contract.d.ts";
import { ApiError, KEPT, Refusal, reply, rpc, serverBase, serverRequest } from "../api/client.ts";
import { keepMadeBytes } from "./attachments.ts";
import { openThread, threadLiveSnapshot } from "./thread-store.ts";

const CLIPS = "read-aloud";
const CLIP_PATH = /^app:\/cache\/files\/read-aloud\/[a-f0-9-]+\.(?:mp3|wav|m4a|ogg)$/;
const EXTENSIONS: Record<string, string> = {
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "audio/mp4": "m4a",
  "audio/ogg": "ogg",
};
const CONSENT_MESSAGE = "Review AI data sharing in Account settings before continuing.";

type Playback = { version: number; controller: AbortController; token: string; base: string };

let stoppedThrough = 0;
let active: Playback | undefined;

function samePlayback(playback: Playback, store: Store): boolean {
  return (
    !playback.controller.signal.aborted &&
    store.get(KEPT.token) === playback.token &&
    serverBase(store) === playback.base
  );
}

const DeviceBotVoicesSchema = z.array(
  z.object({
    server: z.string(),
    account: z.string(),
    botId: z.string(),
    voiceId: z.string(),
    automatic: z.boolean().optional(),
  }),
);

function deviceBotVoices(store: Store) {
  try {
    const raw = JSON.parse(store.get(KEPT.deviceBotVoices) ?? "[]");
    const result = DeviceBotVoicesSchema.safeParse(raw);
    return result.success ? result.data : [];
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return [];
  }
}

function resolveDeviceVoice(
  store: Store,
  server: string,
  account: string,
  botId: string,
  deviceVoice: string,
  useDeviceVoice: boolean,
  voices: readonly { id: string; label: string; language: string }[],
): string {
  if (!botId || !account || !store.get(KEPT.token) || serverBase(store) !== server)
    return deviceVoice;
  const assignments = deviceBotVoices(store);
  const scoped = assignments.filter(
    (entry) => entry.account === account && entry.server === server,
  );
  const current = scoped.find((entry) => entry.botId === botId);
  if (current && !current.automatic)
    return voices.some(({ id }) => id === current.voiceId) ? current.voiceId : deviceVoice;
  if (useDeviceVoice) return deviceVoice;

  const language = voices.find(({ id }) => id === deviceVoice)?.language;
  const candidates = voices
    .flatMap(({ id, label, language: tag }) =>
      tag === language && !isNoveltyVoice({ identifier: id, name: label }) ? [id] : [],
    )
    .sort();
  if (!candidates.length) return deviceVoice;
  if (current && candidates.includes(current.voiceId)) return current.voiceId;

  const taken = new Set(scoped.filter((entry) => entry !== current).map((entry) => entry.voiceId));
  const voiceId = pickUnusedVoice(candidates, taken, botId);
  store.set(
    KEPT.deviceBotVoices,
    JSON.stringify([
      ...assignments.filter((entry) => entry !== current),
      { server, account, botId, voiceId, automatic: true },
    ]),
  );
  return voiceId;
}

export const readAloudSources: Pick<
  Sources,
  | "botAutomaticReading"
  | "deviceBotVoiceAssignments"
  | "saveDeviceBotVoice"
  | "automaticReply"
  | "prepareReadAloud"
  | "prepareDeviceVoice"
  | "renderReadAloud"
  | "cancelReadAloud"
  | "removeReadAloud"
> = {
  deviceBotVoiceAssignments: ([account, signedIn], store) => {
    const server = serverBase(store);
    const voices =
      signedIn && account && store.get(KEPT.token)
        ? deviceBotVoices(store).filter(
            (entry) => entry.server === server && entry.account === account && !entry.automatic,
          )
        : [];
    return { account, server, voices: voices.map(({ botId, voiceId }) => ({ botId, voiceId })) };
  },
  saveDeviceBotVoice: async ([server, account, botId, voiceId], store) => {
    const { error } = await reply(async () => {
      if (!store.get(KEPT.token) || serverBase(store) !== server)
        throw new Refusal("The account changed. Open the bot’s settings again.");
      const voices = deviceBotVoices(store).filter(
        (entry) => entry.server !== server || entry.account !== account || entry.botId !== botId,
      );
      if (voiceId) voices.push({ server, account, botId, voiceId });
      store.set(KEPT.deviceBotVoices, JSON.stringify(voices));
    });
    return { account, server, botId, error };
  },
  botAutomaticReading: async ([botId], store) =>
    botId !== "" && (await rpc(store, "bots/get", { botId })).autoSpeak === true,

  automaticReply: ([
    botId,
    snapshotReady,
    autoSpeak,
    focused,
    callActive,
    seenBot,
    seenMessage,
  ]) => {
    if (!snapshotReady || !botId) return { action: "wait", messageId: "", text: "" };
    const snapshot = threadLiveSnapshot(openThread("bot", botId));
    const decision = nextAutoSpeakAction({
      botId,
      snapshotReady: snapshot?.botId === botId,
      autoSpeak,
      callActive,
      focused,
      lastSpokenBotId: seenBot || null,
      lastSpokenMessageId: seenMessage || null,
      runStatus: snapshot?.run?.status,
      activeRuns: snapshot?.activeRuns,
      messages: snapshot?.messages ?? [],
    });
    return {
      action: decision.action,
      messageId: decision.action === "wait" ? "" : (decision.messageId ?? ""),
      text: decision.action === "speak" ? decision.text : "",
    };
  },

  prepareDeviceVoice: (
    [text, version, server, account, botId, deviceVoice, useDeviceVoice, voices],
    store,
  ) => ({
    version,
    utterances: deviceVoice ? toUtterances(text) : [],
    error: deviceVoice ? "" : "On-device voice is unavailable.",
    settings: deviceVoice ? "" : "voice",
    voice: deviceVoice
      ? resolveDeviceVoice(store, server, account, botId, deviceVoice, useDeviceVoice, voices)
      : "",
  }),

  prepareReadAloud: async ([spaceId, botId, text, version, requestedScope], store) => {
    let utterances: string[] = [];
    let settings = "";
    const { error } = await reply(async () => {
      const token = store.get(KEPT.token);
      if (!token || version <= stoppedThrough || (active && version <= active.version)) return;
      active?.controller.abort();
      const controller = new AbortController();
      const base = serverBase(store);
      active = { version, controller, token, base };
      const { signal } = controller;
      try {
        const scope = requestedScope ? SettingsScopeSchema.parse(requestedScope) : undefined;
        const options = { base, token, space: spaceId || undefined, signal };
        if (!scope) {
          const consent = await rpc(
            store,
            "aiConsent/status",
            { uses: ["voice"], voiceOperation: "synthesize" },
            options,
          ).catch((error) => {
            // Older servers accept the broader voice query only.
            if (!(error instanceof ApiError && error.status === 400)) throw error;
            return rpc(store, "aiConsent/status", { uses: ["voice"] }, options);
          });
          if (consent.recipients.some((recipient) => !recipient.allowed)) {
            settings = "ai-data-sharing";
            throw new Refusal(CONSENT_MESSAGE);
          }
        }
        const plan = await rpc(
          store,
          "voice/prepare",
          { text: "", botId: botId || undefined, scope },
          { ...options, timeout: VOICE_RESPONSE_TIMEOUT_MS },
        );
        if (!plan.ready) {
          settings = "voice";
          throw new Refusal(
            scope
              ? "Connect a voice provider first."
              : "Connect a provider in Voice settings to read messages aloud.",
          );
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
    return { utterances, error, settings, version, voice: "" };
  },
  renderReadAloud: async ([spaceId, botId, text, version, requestedScope], store, storage) => {
    let path = "";
    let settings = "";
    const { error } = await reply(async () => {
      const playback = active;
      if (!playback || playback.version !== version || !samePlayback(playback, store)) return;
      const { base, token, controller } = playback;
      const { signal } = controller;
      const scope = requestedScope ? SettingsScopeSchema.parse(requestedScope) : undefined;
      const response = await serverRequest(
        store,
        "/api/voice/speak",
        { method: "POST", body: { text, botId: botId || undefined, scope } },
        { base, token, space: spaceId || undefined, timeout: VOICE_RESPONSE_TIMEOUT_MS, signal },
      );
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(VOICE_RESPONSE_TIMEOUT_MS)]);
      if (!response.ok) {
        const body = await readVoiceError(response, deadline);
        if (body.code === "AI_CONSENT_REQUIRED") {
          settings = "ai-data-sharing";
          throw new Refusal(CONSENT_MESSAGE);
        }
        throw new Refusal(
          body.error || (scope ? "Could not play a sample." : "Could not read the message aloud."),
        );
      }
      const mimeType = response.headers.get("content-type")?.split(";")[0]?.trim() ?? "";
      const extension = Object.hasOwn(EXTENSIONS, mimeType) ? EXTENSIONS[mimeType] : undefined;
      if (!extension || !samePlayback(playback, store)) {
        if (response.body)
          await bestEffort("discard unused Exact speech response", response.body.cancel());
        if (!extension) throw new Refusal("Could not play the voice recording.");
        return;
      }
      const name = `${crypto.randomUUID()}.${extension}`;
      const file = await keepMadeBytes(storage, CLIPS, name, () =>
        readVoiceAudio(response, deadline),
      );
      if (file && !samePlayback(playback, store)) {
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
