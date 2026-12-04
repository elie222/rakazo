import type { ThreadMessage } from "@rakazo/contracts";
import { applyThreadSendReceipt } from "@rakazo/core/live-thread";
import {
  callClientNonce,
  callRunStatus,
  callTurn,
  isApprovalAskBlock,
  isFarewell,
  isRunWorking,
  isSecretAskBlock,
  speechFromBlocks,
} from "@rakazo/core/voice-call";
import type { Result, Sources, Storage, Store } from "../../app.contract.d.ts";
import {
  ApiError,
  Refusal,
  reply,
  requestHeaders,
  rethrowBake,
  rpc,
  serverBase,
} from "../api/client.ts";
import { emptyFolder } from "../thread/attachments.ts";
import { followThread, fresh } from "../thread/thread.ts";
import type { OpenThread } from "../thread/thread-store.ts";
import { blankThread } from "../thread/thread-store.ts";

/** Where the bot's spoken clips are written so an `audio` can play them; emptied at sign-out. */
const CLIPS = "app:/cache/calls";
/** The server's own deadline for speech, as the other clients wait. */
const VOICE_TIMEOUT_MS = 60_000;
const ENTER_CODE = "Hang up, then enter the code on screen.";
const APPROVE_ON_SCREEN = "Approve or deny it on screen.";
const ANSWER_ASK = "Say yes or no, or answer in a sentence.";

type Start = Result<"callStart">;
type Turn = Result<"callSend">;
type Reply = Result<"callReply">;
type Clip = Result<"callClip">;

const IDLE: Result<"callFeed"> = { seq: 0, connected: false, status: 0 };

let calls = 0;
/** Each call's own copy of its chat, fed by its own stream as the web's call is, whatever is on screen. */
const feeds = new Map<string, OpenThread>();
/** The pieces each reply is spoken in, prepared once per message. */
const prepared = new Map<string, Promise<string[]>>();

function newCallId(): string {
  calls += 1;
  return `${Date.now().toString(36)}${calls.toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

function errorText(error: unknown): string {
  rethrowBake(error);
  if (error instanceof ApiError || error instanceof Refusal) return error.message;
  return "Something went wrong. Try again.";
}

function feed(callId: string): OpenThread {
  let thread = feeds.get(callId);
  if (!thread) {
    thread = blankThread("bot");
    feeds.set(callId, thread);
  }
  return thread;
}

async function snapshot(store: Store, botId: string, callId: string): Promise<OpenThread> {
  const thread = feed(callId);
  await fresh(store, "bot", botId, thread);
  return thread;
}

/** The run whose reply the turn waits for has stopped, here or by the server's word. */
function runFinished(thread: OpenThread, runId: string): boolean {
  if (thread.terminalRuns.has(runId)) return true;
  const status = callRunStatus(thread.snapshot, runId);
  return status !== undefined && !isRunWorking(status);
}

/** What the call says after a reply that asks something, which a call answers its own way. */
function askInstruction(message: ThreadMessage): string {
  const ask = message.blocks.find((block) => block.kind === "ask" && block.status !== "answered");
  if (!ask) return "";
  if (isSecretAskBlock(ask)) return ENTER_CODE;
  if (isApprovalAskBlock(ask)) return APPROVE_ON_SCREEN;
  return ANSWER_ASK;
}

function thenSay(first: string, next: string): string {
  if (!next) return first;
  if (!first) return next;
  return /[.!?…]["'”’)\]]*\s*$/.test(first) ? `${first.trimEnd()} ${next}` : `${first}. ${next}`;
}

/** The bot's finished answer to the caller's latest turn, once its run stopped writing it. */
export function callReplyOf(thread: OpenThread, runId: string, spoken: string): Reply {
  const none: Reply = { run: runId, messageId: "", text: "", finished: false, error: "" };
  const messages = thread.snapshot?.messages ?? [];
  const turnAt = messages.findLastIndex((message) => message.role === "user");
  if (runId && !runFinished(thread, runId)) return none;
  const answer = messages
    .slice(turnAt + 1)
    .findLast(
      (message) =>
        message.role === "bot" &&
        !message.id.startsWith("progress:") &&
        (!runId || message.runId === runId),
    );
  if (answer && answer.id !== spoken) {
    const text = thenSay(speechFromBlocks(answer.blocks), askInstruction(answer));
    if (text) return { ...none, messageId: answer.id, text, finished: true };
  }
  if (!runId) return none;
  const run = thread.snapshot?.run?.id === runId ? thread.snapshot.run : null;
  return { ...none, finished: true, error: run?.error ?? "" };
}

async function prepare(store: Store, botId: string, messageId: string, text: string) {
  const key = `${botId}:${messageId}`;
  let pieces = prepared.get(key);
  if (!pieces) {
    pieces = rpc(store, "voice/prepare", { text, botId }).then((body) => {
      if (!body.ready) throw new Refusal("Connect a voice in Voice settings.");
      return body.utterances;
    });
    prepared.set(key, pieces);
    pieces.catch(() => prepared.delete(key));
  }
  return pieces;
}

/** One spoken piece of a reply, written where the call's `audio` plays it. */
async function render(
  store: Store,
  storage: Storage,
  call: { botId: string; callId: string; messageId: string },
  text: string,
  index: number,
): Promise<string> {
  await storage.fs.mkdir(CLIPS);
  const path = `${CLIPS}/${call.callId}-${call.messageId.replace(/[^\w-]/g, "")}-${index}`;
  let response: Response;
  try {
    response = await fetch(`${serverBase(store)}/api/voice/speak`, {
      method: "POST",
      headers: requestHeaders(store),
      body: JSON.stringify({ text, botId: call.botId, callId: call.callId }),
      exactTimeout: VOICE_TIMEOUT_MS,
    });
  } catch (error) {
    rethrowBake(error);
    throw new ApiError("Can’t reach the server.", 0, "UNREACHABLE");
  }
  if (!response.ok) {
    let detail: { error?: unknown } = {};
    try {
      detail = (await response.json()) as typeof detail;
    } catch {
      // A proxy's error page has no JSON; the status still says what happened.
    }
    throw new ApiError(
      typeof detail.error === "string" && detail.error
        ? detail.error
        : `The server answered ${response.status}.`,
      response.status,
      "",
    );
  }
  await storage.fs.atomicWriteFile(path, new Uint8Array(await response.arrayBuffer()));
  return path;
}

export async function forgetCalls(storage: Storage): Promise<void> {
  prepared.clear();
  feeds.clear();
  await emptyFolder(storage, CLIPS);
}

export const callSources: Pick<
  Sources,
  "callReady" | "callStart" | "callFeed" | "callSend" | "callReply" | "callClip" | "hangUp"
> = {
  // A call needs the deployment to offer calls and a voice to speak the bot's replies.
  callReady: async ([signedIn, spaceId], store) => {
    if (!signedIn) return { ready: false };
    try {
      const me = await rpc(store, "me", {}, { space: spaceId || null });
      if (!me.phoneCallsEnabled) return { ready: false };
      const voice = await rpc(store, "voice/status", undefined, { space: spaceId || null });
      return { ready: voice.ready };
    } catch (error) {
      rethrowBake(error);
      return { ready: false };
    }
  },

  // A new call, and the voice provider the caller has yet to allow, which the call asks for first.
  callStart: async ([_botId, _attempt], store) => {
    const start: Start = {
      id: newCallId(),
      error: "",
      consentKey: "",
      consentScope: "",
      consentVersion: "",
      consentName: "",
    };
    try {
      const status = await rpc(store, "aiConsent/status", { uses: ["voice"] });
      const pending = status.recipients.find(
        (recipient) => recipient.use === "voice" && !recipient.allowed,
      );
      if (!pending) return start;
      return {
        ...start,
        consentKey: pending.key,
        consentScope: status.scope,
        consentVersion: status.version,
        consentName: pending.name,
      };
    } catch (error) {
      return { ...start, error: errorText(error) };
    }
  },

  callFeed: ([botId, callId, _attempt], store) =>
    // The chat's own stream may be open with the same request; a different replay keeps the two apart.
    callId ? followThread(store, "bot", botId, feed(callId), 2) : Promise.resolve(IDLE),

  // The caller's finished sentence: an answer to the bot's question, a word to its running
  // work, or a new message, each marked as this call's.
  callSend: async ([botId, callId, text], store) => {
    const turn: Turn = { error: "", runId: "", caption: "", sent: false, farewell: false };
    try {
      const thread = await snapshot(store, botId, callId);
      const next = callTurn(thread.snapshot, text);
      if (next.kind === "enter_code") return { ...turn, caption: ENTER_CODE };
      if (next.kind === "approve_on_screen")
        return { ...turn, runId: next.runId, caption: APPROVE_ON_SCREEN };
      const clientNonce = callClientNonce(callId);
      let runId = next.kind === "answer" ? next.runId : "";
      if (next.kind === "answer") {
        await rpc(store, "threads/answer", {
          botId,
          runId: next.runId,
          messageId: next.messageId,
          answer: next.answer,
          clientNonce,
        });
      } else if (next.kind === "follow_up") {
        await rpc(store, "threads/followUp", { botId, text, clientNonce });
        runId = thread.snapshot?.run?.id ?? "";
      } else {
        const receipt = await rpc(store, "threads/send", { botId, text, clientNonce });
        runId = receipt.runId ?? "";
        thread.snapshot = applyThreadSendReceipt(
          thread.snapshot,
          { botId, runId: receipt.runId, taskId: receipt.taskId },
          thread.terminalRuns,
        );
      }
      // With the stream down the reply would not arrive on its own.
      if (!thread.connected) thread.stale = true;
      thread.seq += 1;
      return { ...turn, runId, sent: true, farewell: isFarewell(text) };
    } catch (error) {
      return { ...turn, error: errorText(error) || "Could not send that" };
    }
  },

  callReply: async ([botId, callId, runId, spoken], store) => {
    try {
      return callReplyOf(await snapshot(store, botId, callId), runId, spoken);
    } catch (error) {
      return { run: runId, messageId: "", text: "", finished: true, error: errorText(error) };
    }
  },

  // The reply's `index`th piece as a file to play, and how many pieces it has.
  callClip: async ([botId, callId, messageId, text, index], store, storage) => {
    const clip: Clip = { messageId, at: index, path: "", count: 0, error: "" };
    if (!messageId || !text) return clip;
    try {
      const pieces = await prepare(store, botId, messageId, text);
      const piece = pieces[index];
      if (piece === undefined) return { ...clip, count: pieces.length };
      const path = await render(store, storage, { botId, callId, messageId }, piece, index);
      return { ...clip, path, count: pieces.length };
    } catch (error) {
      return { ...clip, error: errorText(error) };
    }
  },

  // The caller hung up: the server closes the call card and lets the bot finish what was asked.
  hangUp: ([botId, callId, seconds], store) =>
    reply(async () => {
      feeds.delete(callId);
      await rpc(store, "threads/endCall", {
        botId,
        callId,
        ...(seconds > 0 ? { durationSeconds: Math.round(seconds) } : {}),
      });
    }),
};
