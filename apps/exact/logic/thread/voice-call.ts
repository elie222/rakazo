import {
  callClientNonce,
  callTurn,
  createCallSendTracker,
  latestSpokenCallReply,
  newClientId,
} from "@rakazo/core/call-client";
import { speechFromBlocks } from "@rakazo/core/speech-text";
import { bestEffort } from "@rakazo/logging/best-effort";
import * as z from "zod";
import type { Sources, Storage, Store } from "../../app.contract.d.ts";
import { ApiError, KEPT, Refusal, reply, rethrowBake, rpc, serverBase } from "../api/client.ts";
import { openThread } from "./thread-store.ts";

const CALL_FILE = "app:/data/voice-call.json";

const callRecordSchema = z.object({
  id: z.string(),
  botId: z.string(),
  userId: z.string(),
  base: z.string(),
  space: z.string(),
  startedAt: z.number(),
});

type CallRecord = z.infer<typeof callRecordSchema>;
type Call = CallRecord & { token: string; closing?: Promise<void> };

async function keptCall(storage: Storage): Promise<CallRecord | undefined> {
  try {
    const record = JSON.parse(new TextDecoder().decode(await storage.fs.readFile(CALL_FILE)));
    return callRecordSchema.safeParse(record).data;
  } catch (error) {
    rethrowBake(error);
    if ((error as { code?: string } | null)?.code !== "ENOENT") {
      console.warn("Could not read the current voice call.");
    }
    return undefined;
  }
}

async function clearKeptCall(storage: Storage, id: string): Promise<void> {
  if ((await keptCall(storage))?.id === id)
    await bestEffort("clear Exact voice call", storage.fs.rm(CALL_FILE));
}

const sends = createCallSendTracker();
let active: Call | undefined;

function belongsTo(call: Call, store: Store): boolean {
  return serverBase(store) === call.base && store.get(KEPT.token) === call.token;
}

export function callRecordingContext(callId: string, store: Store) {
  const call = active;
  if (call?.id !== callId || call.closing || !belongsTo(call, store))
    throw new Refusal("The call has ended.");
  const thread = openThread("bot", call.botId);
  if (!thread.snapshot || thread.stale)
    throw new Refusal("Wait for the conversation to reconnect.");
  const refusal = callPromptRefusal(callTurn(thread.snapshot, "").kind);
  if (refusal) throw new Refusal(refusal);
  return { base: call.base, space: call.space, token: call.token };
}

function callPromptRefusal(kind: ReturnType<typeof callTurn>["kind"]): string {
  if (kind === "enter_code") return "Enter the code in chat.";
  if (kind === "approve_on_screen") return "Review the request in chat.";
  return "";
}

async function callClosingToken(call: Call, store: Store): Promise<string> {
  const base = serverBase(store);
  const token = store.get(KEPT.token);
  if (!token || base !== call.base) throw new Refusal("Sign in again to end the call.");
  if (token === call.token) return token;
  // Account settings may rotate the session in another Exact window.
  const { userId } = await rpc(store, "me", {}, { base, token, space: null });
  if (userId !== call.userId || store.get(KEPT.token) !== token || serverBase(store) !== base)
    throw new Refusal("Sign in again to end the call.");
  call.token = token;
  return token;
}

function finishCall(call: Call, store: Store, storage: Storage): Promise<void> {
  if (call.closing) return call.closing;
  let failure: unknown;
  call.closing = sends
    .closeAfterSends(call.id, async () => {
      try {
        const token = await callClosingToken(call, store);
        await rpc(
          store,
          "threads/endCall",
          {
            botId: call.botId,
            callId: call.id,
            durationSeconds: Math.max(0, Math.floor((Date.now() - call.startedAt) / 1000)),
          },
          { base: call.base, space: call.space, token },
        ).catch((error) => {
          if (!(error instanceof ApiError && error.status === 404)) throw error;
        });
      } catch (error) {
        failure = error;
      }
    })
    .then(() => {
      if (failure) throw failure;
      if (active === call) active = undefined;
      return clearKeptCall(storage, call.id);
    })
    .finally(() => {
      call.closing = undefined;
    });
  return call.closing;
}

export async function forgetVoiceCall(store: Store, storage: Storage): Promise<void> {
  const saved = await keptCall(storage);
  const call = saved ? (active?.id === saved.id ? active : { ...saved, token: "" }) : active;
  if (!call) return;
  await bestEffort(
    "close Exact voice call before clearing session",
    finishCall(call, store, storage),
  );
  if (active === call) active = undefined;
  await clearKeptCall(storage, call.id);
}

export const voiceCallSources: Pick<
  Sources,
  "startVoiceCall" | "sendVoiceTurn" | "readVoiceCall" | "hangUpVoiceCall"
> = {
  startVoiceCall: async ([space, botId], store, storage) => {
    let id = "";
    let settings = "";
    const { error } = await reply(async () => {
      const token = store.get(KEPT.token);
      if (!token || !space || !botId) return;
      const base = serverBase(store);
      await forgetVoiceCall(store, storage);
      if (store.get(KEPT.token) !== token || serverBase(store) !== base) return;
      const options = { base, token, space };
      const [voice, consent, profile] = await Promise.all([
        rpc(store, "voice/status", {}, options),
        rpc(store, "aiConsent/status", { uses: ["voice"] }, options),
        rpc(store, "me", {}, { ...options, space: null }),
      ]);
      if (consent.recipients.some((recipient) => !recipient.allowed)) {
        settings = "ai-data-sharing";
        throw new Refusal("Review AI data sharing in Account settings before starting a call.");
      }
      if (!voice.ready || !voice.transcribe) {
        settings = "voice";
        throw new Refusal("Connect speech and transcription in Voice settings to make a call.");
      }
      const record = {
        base,
        space,
        botId,
        userId: profile.userId,
        id: newClientId(),
        startedAt: Date.now(),
      };
      const call = { ...record, token };
      if (!belongsTo(call, store)) return;
      await storage.fs.atomicWriteFile(CALL_FILE, new TextEncoder().encode(JSON.stringify(record)));
      if (!belongsTo(call, store)) {
        await clearKeptCall(storage, call.id);
        return;
      }
      active = call;
      id = call.id;
    });
    return { id, settings, error };
  },

  readVoiceCall: ([callId], store) => {
    const call = active;
    const thread =
      call?.id === callId && belongsTo(call, store) ? openThread("bot", call.botId) : undefined;
    const snapshot = thread?.snapshot;
    if (!snapshot) return { canSpeak: false, replyId: "", speech: "", ended: false };
    const lastReply = latestSpokenCallReply(
      snapshot.messages.filter((message) => !message.id.startsWith("progress:")),
      callId,
    );
    const ended = snapshot.messages.some((message) =>
      message.blocks.some((block) => block.kind === "voice_call" && block.callId === callId),
    );
    return {
      canSpeak: !thread.stale && !callPromptRefusal(callTurn(snapshot, "").kind),
      replyId: lastReply?.id ?? "",
      speech: lastReply ? speechFromBlocks(lastReply.blocks) : "",
      ended,
    };
  },

  sendVoiceTurn: ([callId, speech], store) =>
    reply(async () => {
      const call = active;
      if (call?.id !== callId || call.closing || !belongsTo(call, store) || !speech.trim()) return;
      const { botId } = call;
      const thread = openThread("bot", botId);
      if (!thread.snapshot) throw new Refusal("Wait for the conversation to load.");
      const turn = callTurn(thread.snapshot, speech.trim());
      const refusal = callPromptRefusal(turn.kind);
      if (refusal) throw new Refusal(refusal);
      const clientNonce = callClientNonce(callId);
      const input = { botId, clientNonce };
      const sent =
        turn.kind === "answer"
          ? rpc(
              store,
              "threads/answer",
              { ...input, runId: turn.runId, messageId: turn.messageId, answer: turn.answer },
              call,
            )
          : turn.kind === "follow_up"
            ? rpc(store, "threads/followUp", { ...input, text: speech.trim() }, call)
            : rpc(store, "threads/send", { ...input, text: speech.trim() }, call);
      const release = sends.track(callId, sent);
      try {
        await sent;
      } finally {
        release();
      }
    }),

  hangUpVoiceCall: ([callId], store, storage) =>
    reply(async () => {
      const call = active;
      if (call?.id === callId) await finishCall(call, store, storage);
    }),
};
