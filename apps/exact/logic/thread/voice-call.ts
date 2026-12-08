import type { ThreadSnapshot } from "@rakazo/contracts";
import { AppLocaleSchema } from "@rakazo/contracts";
import {
  callClientNonce,
  callIsRinging,
  callRunStatus,
  callTurn,
  createCallSendTracker,
  isRunWorking,
  latestSpokenCallReply,
  newClientId,
  nextWaitUnit,
  respondToIncomingCall,
} from "@rakazo/core/call-client";
import { displayName } from "@rakazo/core/display-name";
import { callAutoLanguagePreference } from "@rakazo/core/speech-locale";
import { speechFromBlocks } from "@rakazo/core/speech-text";
import { matchUiLocale } from "@rakazo/core/ui-locale";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { Sources, Storage, Store } from "../../app.contract.d.ts";
import { ApiError, KEPT, Refusal, reply, rpc, serverBase } from "../api/client.ts";
import type { CallRecord } from "./call-records.ts";
import {
  abandonedCall,
  listCallRecords,
  readCallRecord,
  recordCallPresence,
  removeCallRecord,
  writeCallRecord,
} from "./call-records.ts";
import { openThread } from "./thread-store.ts";

type Call = CallRecord & {
  token: string;
  language?: string;
  opening?: string;
  waiting?: { replyId: string; runId?: string; previousMessageId: string; snapshotRequest: number };
  closedAt?: number;
  closing?: Promise<void>;
};

const sends = createCallSendTracker();
let active: Call | undefined;

function callPreferences(store: Store) {
  return {
    sounds: store.get(KEPT.callSounds) !== "0",
    waitingSound: store.get(KEPT.callWaitingSound) !== "0",
    greeting: store.get(KEPT.callGreeting) !== "0",
    autoLanguage: callAutoLanguagePreference.parse(store.get(KEPT.callAutoLanguage) ?? null),
  };
}

function spokenReply(snapshot: ThreadSnapshot, callId: string) {
  return latestSpokenCallReply(
    snapshot.messages.filter(
      (message) =>
        !message.id.startsWith("progress:") && message.blocks[0]?.kind !== "call_request",
    ),
    callId,
  );
}

function lastCallUserMessage(snapshot: ThreadSnapshot, callId: string) {
  return snapshot.messages.findLast(
    (message) => message.role === "user" && message.callId === callId,
  );
}

/** The pinned Exact host supports this lease but omits it from its generated Store type. */
export function withCallLifecycle(store: Store, work: () => Promise<void>): Promise<void> {
  const leased = store as Store & {
    exclusive(name: string, work: () => Promise<void>): Promise<void>;
  };
  return leased.exclusive(KEPT.callLifecycle, work);
}

function callReply(store: Store, work: () => Promise<void>) {
  return reply(() => withCallLifecycle(store, work));
}

function belongsTo(call: Call, store: Store): boolean {
  return serverBase(store) === call.base && store.get(KEPT.token) === call.token;
}

export async function checkedCall(callId: string, store: Store, storage: Storage): Promise<Call> {
  const call = active;
  if (call?.id !== callId || call.closing || !(await readCallRecord(storage, callId)))
    throw new Refusal("The call has ended.");
  await tokenForCall(call, store);
  if (active !== call || call.closing || !belongsTo(call, store))
    throw new Refusal("The call has ended.");
  return call;
}

export async function callRecordingContext(callId: string, store: Store, storage: Storage) {
  const call = await checkedCall(callId, store, storage);
  const thread = openThread("bot", call.botId);
  const snapshot = thread.view?.live;
  if (!snapshot || thread.stale || !thread.connected)
    throw new ApiError("Wait for the conversation to reconnect.", 0, "UNREACHABLE");
  const refusal = callPromptRefusal(callTurn(snapshot, "").kind);
  if (refusal) throw new Refusal(refusal);
  return { base: call.base, space: call.space, token: call.token, language: call.language };
}

function callPromptRefusal(kind: ReturnType<typeof callTurn>["kind"]): string {
  if (kind === "enter_code") return "Enter the code in chat.";
  if (kind === "approve_on_screen") return "Review the request in chat.";
  return "";
}

async function tokenForCall(call: Call, store: Store): Promise<string> {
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
  if (active === call) call.closedAt ??= Date.now();
  const elapsed =
    call.closedAt === undefined || call.closedAt < call.startedAt
      ? {}
      : { durationSeconds: Math.max(0, Math.floor((call.closedAt - call.startedAt) / 1000)) };
  let failure: unknown;
  call.closing = sends
    .closeAfterSends(call.id, async () => {
      try {
        const token = await tokenForCall(call, store);
        await rpc(
          store,
          "threads/endCall",
          {
            botId: call.botId,
            callId: call.id,
            ...elapsed,
          },
          { base: call.base, space: call.space, token },
        ).catch((error) => {
          if (!(error instanceof ApiError && error.status === 404)) throw error;
        });
      } catch (error) {
        failure = error;
      }
    })
    .then(async () => {
      if (failure) throw failure;
      await removeCallRecord(storage, call.id);
      if (active === call) active = undefined;
    })
    .finally(() => {
      call.closing = undefined;
    });
  return call.closing;
}

async function finishLocalCall(call: Call, store: Store, storage: Storage): Promise<void> {
  const recorded = await bestEffort(
    "check the saved Exact voice call before closing it",
    readCallRecord(storage, call.id).then((record) => record ?? null),
  );
  if (recorded !== null) await finishCall(call, store, storage);
  else if (active === call) active = undefined;
}

export function detachVoiceCall(): void {
  active = undefined;
}

async function ownedVoiceCalls(
  calls: CallRecord[],
  store: Store,
  base: string,
  token: string,
): Promise<Call[]> {
  const local = calls.filter((call) => call.base === base);
  if (local.length === 0 || store.get(KEPT.token) !== token || serverBase(store) !== base)
    return [];
  const { userId } = await rpc(store, "me", {}, { base, token, space: null });
  if (store.get(KEPT.token) !== token || serverBase(store) !== base) return [];
  return local
    .filter((call) => call.userId === userId)
    .map((call) => (active?.id === call.id ? active : { ...call, token }));
}

async function callRecordsForSession(
  store: Store,
  storage: Storage,
  base: string,
  token: string,
): Promise<Call[]> {
  const pending =
    (await bestEffort("read pending Exact voice calls", listCallRecords(storage))) ?? [];
  const calls = new Map(pending.map((saved) => [saved.id, saved]));
  if (active) calls.set(active.id, active);
  return (
    (await bestEffort(
      "check the Exact voice calls owned by this session",
      ownedVoiceCalls([...calls.values()], store, base, token),
    )) ?? []
  );
}

export async function forgetVoiceCall(
  store: Store,
  storage: Storage,
  base: string,
  token: string,
): Promise<void> {
  await bestEffort(
    "coordinate Exact call cleanup across windows",
    withCallLifecycle(store, async () => {
      const ownedCalls = await callRecordsForSession(store, storage, base, token);
      await Promise.all(
        ownedCalls.map((call) =>
          bestEffort(
            "close Exact voice call before clearing session",
            finishCall(call, store, storage),
          ),
        ),
      );
    }),
  );
}

export const voiceCallSources: Pick<
  Sources,
  | "callPreferences"
  | "saveCallSounds"
  | "saveCallWaitingSound"
  | "nextCallWaitingClip"
  | "saveCallGreeting"
  | "saveCallAutoLanguage"
  | "startVoiceCall"
  | "declineVoiceCall"
  | "sendVoiceTurn"
  | "readVoiceCall"
  | "hangUpVoiceCall"
  | "touchVoiceCall"
  | "recoverVoiceCalls"
> = {
  callPreferences: (_args, store) => callPreferences(store),
  saveCallSounds: ([enabled], store) =>
    reply(async () => {
      if (enabled) store.forget(KEPT.callSounds);
      else store.set(KEPT.callSounds, "0");
    }),
  saveCallWaitingSound: ([enabled], store) =>
    reply(async () => {
      if (enabled) store.forget(KEPT.callWaitingSound);
      else store.set(KEPT.callWaitingSound, "0");
    }),
  nextCallWaitingClip: ([last]) => {
    const { pattern, tone } = nextWaitUnit(last);
    return { pattern, src: `assets/calls/wait-${tone}-${String(pattern).padStart(2, "0")}.wav` };
  },
  saveCallGreeting: ([enabled], store) =>
    reply(async () => {
      if (enabled) store.forget(KEPT.callGreeting);
      else store.set(KEPT.callGreeting, "0");
    }),
  saveCallAutoLanguage: ([enabled], store) =>
    reply(async () => {
      const value = callAutoLanguagePreference.serialize(enabled);
      if (value === null) store.forget(KEPT.callAutoLanguage);
      else store.set(KEPT.callAutoLanguage, value);
    }),

  startVoiceCall: async ([space, botId, botName, incomingId, expiresAt], store, storage) => {
    let id = "";
    let sounds = false;
    let greeting = "";
    let settings = "";
    let settled = false;
    const { error } = await callReply(store, async () => {
      const token = store.get(KEPT.token);
      if (!token || !space || !botId) return;
      const base = serverBase(store);
      const options = { base, token, space };
      const profile = await rpc(store, "me", {}, { ...options, space: null });
      if (!profile.phoneCallsEnabled) throw new Refusal("Calls are no longer available.");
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
      if (store.get(KEPT.token) !== token || serverBase(store) !== base) return;
      const previous = active;
      if (previous?.base === base && previous.userId === profile.userId) {
        await finishLocalCall(previous, store, storage);
      } else if (previous) {
        // Leave the saved call for recovery under its own account.
        active = undefined;
      }
      if (store.get(KEPT.token) !== token || serverBase(store) !== base) return;
      const record = {
        base,
        space,
        botId,
        userId: profile.userId,
        id: incomingId || newClientId(),
        startedAt: Date.now(),
      };
      let receivedAnswerKey: string | undefined;
      let opening: string | undefined;
      if (incomingId) {
        if (!callIsRinging({ expiresAt })) {
          settled = true;
          return;
        }
        const answerKey = newClientId();
        try {
          const answered = await respondToIncomingCall({ expiresAt }, () =>
            rpc(store, "threads/answerCall", { botId, callId: incomingId, answerKey }, options),
          );
          settled = true;
          opening = answered.opening;
          if (answered.answerKey === answerKey) receivedAnswerKey = answerKey;
          record.startedAt = Date.now();
        } catch (error) {
          if (!(error instanceof ApiError && error.status === 409)) throw error;
          settled = true;
          return;
        }
      }
      const preferences = callPreferences(store);
      const locale = matchUiLocale(
        profile.locale ?? globalThis.navigator?.language,
        AppLocaleSchema.options,
      );
      const language = preferences.autoLanguage ? undefined : locale.split("-")[0];
      const call = { ...record, token, opening, language };
      const pickup = receivedAnswerKey && {
        botId,
        callId: incomingId,
        answerKey: receivedAnswerKey,
      };
      if (!belongsTo(call, store)) {
        if (pickup)
          await bestEffort(
            "release an Exact pickup after a session change",
            rpc(store, "threads/releaseCallAnswer", pickup, options),
          );
        return;
      }
      try {
        await writeCallRecord(storage, record);
      } catch (error) {
        if (pickup)
          await bestEffort(
            "close an incoming Exact call that could not be saved",
            rpc(store, "threads/releaseCallAnswer", pickup, options),
          );
        else if (incomingId)
          await bestEffort(
            "close an incoming Exact call that could not be saved",
            finishCall(call, store, storage),
          );
        throw error;
      }
      if (pickup && belongsTo(call, store)) {
        try {
          await rpc(store, "threads/confirmCallAnswer", pickup, options);
        } catch (error) {
          if (error instanceof ApiError && error.status === 409) {
            await bestEffort("remove an expired Exact pickup", removeCallRecord(storage, call.id));
          } else {
            await bestEffort(
              "close an Exact pickup whose confirmation did not arrive",
              rpc(
                store,
                "threads/endCall",
                { botId, callId: incomingId, durationSeconds: 0 },
                options,
              ).then(() => removeCallRecord(storage, call.id)),
            );
          }
          throw error;
        }
      }
      if (!belongsTo(call, store)) {
        if (incomingId)
          await bestEffort(
            "close an incoming Exact call after a session change",
            finishCall(call, store, storage),
          );
        else await removeCallRecord(storage, call.id);
        return;
      }
      active = call;
      id = call.id;
      sounds = preferences.sounds;
      if (!incomingId && preferences.greeting && botName.trim()) {
        const caller = displayName(profile.name, "").split(/\s+/u)[0];
        greeting = `Hello${caller ? ` ${caller}` : ""}, ${botName.trim()} here.`;
      }
    });
    return { id, settings, error, settled, greeting, sounds };
  },

  declineVoiceCall: async ([callId, expiresAt], store) => {
    let settled = false;
    const { error } = await reply(async () => {
      if (callIsRinging({ expiresAt })) {
        try {
          await respondToIncomingCall({ expiresAt }, () =>
            rpc(store, "notifications/declineIncomingCall", { callId }, { space: null }),
          );
        } catch (error) {
          if (!(error instanceof ApiError && [404, 409].includes(error.status))) throw error;
        }
      }
      settled = true;
    });
    return { error, settled };
  },

  readVoiceCall: async ([callId, turnRevision], store, storage) => {
    const empty = {
      canSpeak: false,
      blocked: false,
      replyId: "",
      speech: "",
      ended: false,
      waiting: false,
      turnRevision,
    };
    const call = active;
    if (!call || call.id !== callId || call.closing) return empty;
    if (!(await readCallRecord(storage, callId))) return { ...empty, ended: true };
    const token = await bestEffort(
      "verify the Exact voice call session",
      tokenForCall(call, store).catch((error) => {
        if (
          error instanceof Refusal ||
          (error instanceof ApiError && [401, 403].includes(error.status))
        )
          return null;
        throw error;
      }),
    );
    if (!token || active !== call || call.closing || !belongsTo(call, store)) return empty;
    const thread = openThread("bot", call.botId);
    const snapshot = thread.view?.live;
    if (!snapshot) return empty;
    const lastReply = spokenReply(snapshot, callId);
    const ended = snapshot.messages.some((message) =>
      message.blocks.some((block) => block.kind === "voice_call" && block.callId === callId),
    );
    const blocked = callPromptRefusal(callTurn(snapshot, "").kind) !== "";
    const waiting = call.waiting;
    if (waiting && (ended || blocked || (lastReply && lastReply.id !== waiting.replyId)))
      call.waiting = undefined;
    if (call.waiting && !call.waiting.runId) {
      const sent = lastCallUserMessage(snapshot, callId);
      // A new live message has its id and run before the saved snapshot supplies its sequence.
      if (sent && sent.id !== call.waiting.previousMessageId) call.waiting.runId = sent.runId;
    }
    const runId = call.waiting?.runId;
    const status = runId ? callRunStatus(snapshot, runId) : undefined;
    // A snapshot requested after the receipt has had a chance to see that run, even if
    // reconnecting skipped its terminal event. Live events alone can arrive before the run does.
    if (
      runId &&
      (thread.terminalRuns.has(runId) ||
        (call.waiting &&
          thread.snapshotResponse > call.waiting.snapshotRequest &&
          status === undefined))
    ) {
      call.waiting = undefined;
    }
    return {
      canSpeak: thread.connected && !thread.stale && !blocked,
      blocked,
      replyId: lastReply?.id ?? (call.opening ? `opening:${call.id}` : ""),
      speech: lastReply ? speechFromBlocks(lastReply.blocks) : (call.opening ?? ""),
      ended,
      waiting: Boolean(
        call.waiting &&
          store.get(KEPT.callWaitingSound) !== "0" &&
          thread.connected &&
          !thread.stale &&
          (status === undefined || isRunWorking(status)),
      ),
      turnRevision,
    };
  },

  sendVoiceTurn: ([callId, speech], store, storage) =>
    callReply(store, async () => {
      if (!speech.trim()) return;
      const call = await checkedCall(callId, store, storage);
      if (active !== call || call.closing || !belongsTo(call, store))
        throw new Refusal("The call has ended.");
      const { botId } = call;
      const thread = openThread("bot", botId);
      const snapshot = thread.view?.live;
      if (!snapshot || thread.stale || !thread.connected)
        throw new Refusal("Wait for the conversation to reconnect.");
      const turn = callTurn(snapshot, speech.trim());
      const refusal = callPromptRefusal(turn.kind);
      if (refusal) throw new Refusal(refusal);
      const waiting = {
        replyId: spokenReply(snapshot, callId)?.id ?? "",
        previousMessageId: lastCallUserMessage(snapshot, callId)?.id ?? "",
      };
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
        const receipt = await sent;
        const runId =
          turn.kind === "answer" ? turn.runId : "runId" in receipt ? receipt.runId : undefined;
        if (active === call && !call.closing && (runId || turn.kind === "follow_up"))
          call.waiting = {
            ...waiting,
            runId: runId ?? undefined,
            snapshotRequest: thread.snapshotRequest,
          };
      } finally {
        release();
      }
    }),

  touchVoiceCall: ([callId], _store, storage) =>
    reply(async () => {
      const call = active;
      if (call?.id !== callId || call.closing || !(await readCallRecord(storage, callId))) return;
      if (active === call && !call.closing) await recordCallPresence(storage, call);
    }),

  recoverVoiceCalls: (_args, store, storage) =>
    reply(async () => {
      const base = serverBase(store);
      const token = store.get(KEPT.token);
      if (!token || !base) return;
      const calls = await listCallRecords(storage);
      const stale = await Promise.all(
        calls
          .filter((call) => call.base === base && call.id !== active?.id)
          .map(async (call) =>
            (await bestEffort("check Exact voice call presence", abandonedCall(storage, call)))
              ? call
              : undefined,
          ),
      );
      const owned = await ownedVoiceCalls(
        stale.filter((call) => call !== undefined),
        store,
        base,
        token,
      );
      await Promise.all(
        owned.map((call) =>
          bestEffort(
            "recover an abandoned Exact voice call",
            (async () => {
              if (active?.id !== call.id && (await abandonedCall(storage, call)))
                await finishCall(call, store, storage);
            })(),
          ),
        ),
      );
    }),

  hangUpVoiceCall: ([callId], store, storage) =>
    reply(async () => {
      const call = active;
      if (call?.id === callId) await finishLocalCall(call, store, storage);
    }),
};
