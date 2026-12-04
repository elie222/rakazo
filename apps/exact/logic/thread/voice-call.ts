import {
  callClientNonce,
  callTurn,
  createCallSendTracker,
  latestSpokenCallReply,
  newClientId,
  pendingCallSecretAsk,
} from "@rakazo/core/call-client";
import { speechFromBlocks } from "@rakazo/core/speech-text";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { Sources, Store } from "../../app.contract.d.ts";
import { ApiError, KEPT, Refusal, reply, rpc, serverBase } from "../api/client.ts";
import { openThread } from "./thread-store.ts";

type Call = {
  id: string;
  botId: string;
  base: string;
  space: string;
  token: string;
  startedAt: number;
  closing?: Promise<void>;
};

const sends = createCallSendTracker();
let active: Call | undefined;

function belongsTo(call: Call, store: Store): boolean {
  return serverBase(store) === call.base && store.get(KEPT.token) === call.token;
}

export function callRecordingContext(callId: string, store: Store) {
  const call = active;
  if (call?.id !== callId || !belongsTo(call, store)) throw new Refusal("The call has ended.");
  const thread = openThread("bot", call.botId);
  if (!thread.snapshot || thread.stale)
    throw new Refusal("Wait for the conversation to reconnect.");
  if (pendingCallSecretAsk(thread.snapshot)) throw new Refusal("Enter the code in chat.");
  return { base: call.base, space: call.space, token: call.token };
}

function finishCall(call: Call, store: Store): Promise<void> {
  if (call.closing) return call.closing;
  let failure: unknown;
  call.closing = sends
    .closeAfterSends(call.id, async () => {
      if (!belongsTo(call, store)) return;
      try {
        await rpc(
          store,
          "threads/endCall",
          {
            botId: call.botId,
            callId: call.id,
            durationSeconds: Math.max(0, Math.floor((Date.now() - call.startedAt) / 1000)),
          },
          call,
        );
      } catch (error) {
        if (!(error instanceof ApiError && error.status === 404)) failure = error;
      }
    })
    .then(() => {
      if (failure) throw failure;
      if (active === call) active = undefined;
    })
    .finally(() => {
      call.closing = undefined;
    });
  return call.closing;
}

export async function forgetVoiceCall(store: Store): Promise<void> {
  const call = active;
  if (!call) return;
  await bestEffort("close Exact voice call before clearing session", finishCall(call, store));
  if (active === call) active = undefined;
}

export const voiceCallSources: Pick<
  Sources,
  "startVoiceCall" | "sendVoiceTurn" | "readVoiceCall" | "hangUpVoiceCall"
> = {
  startVoiceCall: async ([space, botId], store) => {
    let id = "";
    let settings = "";
    const { error } = await reply(async () => {
      const token = store.get(KEPT.token);
      if (!token || !space || !botId) return;
      const base = serverBase(store);
      const options = { base, token, space };
      const [voice, consent] = await Promise.all([
        rpc(store, "voice/status", {}, options),
        rpc(store, "aiConsent/status", { uses: ["voice"] }, options),
      ]);
      if (consent.recipients.some((recipient) => !recipient.allowed)) {
        settings = "ai-data-sharing";
        throw new Refusal("Review AI data sharing in Account settings before starting a call.");
      }
      if (!voice.ready || !voice.transcribe) {
        settings = "voice";
        throw new Refusal("Connect speech and transcription in Voice settings to make a call.");
      }
      const call = { ...options, botId, id: newClientId(), startedAt: Date.now() };
      if (!belongsTo(call, store)) return;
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
      canSpeak: !thread.stale && !pendingCallSecretAsk(snapshot),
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
      if (turn.kind === "enter_code") throw new Refusal("Enter the code in chat.");
      if (turn.kind === "approve_on_screen") throw new Refusal("Review the request in chat.");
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

  hangUpVoiceCall: ([callId], store) =>
    reply(async () => {
      const call = active;
      if (call?.id === callId) await finishCall(call, store);
    }),
};
