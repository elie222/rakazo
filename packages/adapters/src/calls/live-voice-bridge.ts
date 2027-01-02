import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type {
  JobPublisher,
  RealtimeFanout,
  RealtimeVoiceEvent,
  RealtimeVoiceSessionRequest,
} from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import type {
  LiveVoiceClientMessage,
  LiveVoicePlayer,
  LiveVoiceResume,
  LiveVoiceServerMessage,
} from "@rakazo/contracts/voice-live";
import { LIVE_VOICE_PLAYERS, VOICE_LIVE_WS_PATH } from "@rakazo/contracts/voice-live";
import { ClientError, callClientNonce, newClientId } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  appendEventInTransaction,
  createThreadMessageInTransaction,
  runAsTenant,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { WebSocket } from "ws";
import { WebSocketServer } from "ws";
import type { UserDeviceGateway } from "../computers/host/user-device-protocol.js";
import { hasWords } from "../providers/voice/openai/live-transcript.js";
import { wakeRun } from "../runs/wakeups/wake-run.js";
import { recordCallEnd } from "./call-request.js";
import { LiveScreenDenied, liveScreenApprovalId, liveScreenSession } from "./live-screen.js";
import {
  LIVE_VOICE_DELEGATION_REPLIES,
  LIVE_VOICE_TOOL_REPLIES,
  liveVoiceCallContext,
  liveVoiceDelegationInstructions,
  liveVoiceInstructions,
  SCREEN_REPLIES,
} from "./live-voice.prompt.js";
import { LIVE_VOICE_TOOLS, liveScreenTool } from "./live-voice.tool-definition.js";
import { LiveVoiceDelegations } from "./live-voice-delegations.js";
import { LiveVoiceDevice } from "./live-voice-device.js";
import { LiveVoiceEnding } from "./live-voice-ending.js";
import { LiveVoiceFloor } from "./live-voice-floor.js";
import type { OpenedLiveVoice } from "./live-voice-model.js";
import { LiveVoiceModel } from "./live-voice-model.js";
import { liveVoiceNewsText, repeatsLiveModel, repliesToCaller } from "./live-voice-news.js";
import { loadLiveVoiceOpening, loadRecentVoiceChat } from "./live-voice-opening.js";
import { LiveVoicePlayback } from "./live-voice-playback.js";
import { LiveVoiceRuns } from "./live-voice-run.js";

const MAX_CLIENT_MESSAGE_BYTES = 512 * 1024;
const AUTH_TIMEOUT_MS = 10_000;
const MAX_PENDING_UPGRADES = 32;
const MAX_SESSIONS_PER_USER = 2;
/** A device that takes a call back says so at once. */
const RETURN_TIMEOUT_MS = 5_000;
const CALL_OVER =
  "The call ended while you were disconnected. Anything still being worked on will appear in the chat.";
const SAFE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

interface LiveVoiceBridgeDeps {
  userDevices?: UserDeviceGateway;
  prisma: PrismaClient;
  events: ThreadEvents;
  jobs: JobPublisher;
  realtime: Pick<RealtimeFanout, "subscribe">;
  authenticate: (request: Request) => Promise<Actor | null>;
  trustedOrigin: (origin: string) => boolean;
  resolveBotThread: (
    actor: Actor,
    botId: string,
  ) => Promise<{ botId: string; threadId: string } | null>;
  assertCanSend?: (actor: Actor, botId: string) => Promise<void>;
  openRealtime: (
    actor: Actor,
    request: Omit<RealtimeVoiceSessionRequest, "apiKey">,
    /** Refused unless the user's voice settings still lead to this connection and model. */
    account?: string,
  ) => Promise<OpenedLiveVoice>;
}

/** A call under way that its device can take back. */
interface LiveVoiceCall {
  actor: Actor;
  botId: string;
  device: LiveVoiceDevice;
  /** Why the user may no longer talk to the bot, if so. */
  refusal: () => Promise<string | undefined>;
}

const callKey = (actor: Actor, callId: string) => `${actor.userId}:${callId}`;

function toFetchRequest(request: IncomingMessage, spaceId?: string): Request {
  const headers = new Headers();
  for (const [key, value] of Object.entries(request.headers)) {
    if (Array.isArray(value)) {
      for (const entry of value) headers.append(key, entry);
    } else if (value !== undefined) {
      headers.set(key, value);
    }
  }
  if (spaceId) headers.set("x-rakazo-space-id", spaceId);
  const host = request.headers.host ?? "localhost";
  const url = `http://${host}${request.url ?? "/"}`;
  return new Request(url, { method: "GET", headers });
}

function rejectUpgrade(socket: Duplex, status: number, message: string): void {
  if (!socket.destroyed) {
    socket.end(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  }
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Carries browser/desktop WebSocket connections for in-app live speech-to-speech calls
 * (`/api/voice/live`), bridging 24 kHz PCM16 audio to whichever realtime `VoiceProvider`
 * the user has configured (OpenAI, Google Gemini, or xAI).
 */
export class LiveVoiceBridge {
  private readonly wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_CLIENT_MESSAGE_BYTES,
  });
  private readonly active = new Set<() => Promise<void>>();
  private readonly userSessions = new Map<string, number>();
  /** Only in this process: a device that returns to another one is told that its call is over. */
  private readonly calls = new Map<string, LiveVoiceCall>();
  private pendingUpgrades = 0;

  constructor(private readonly deps: LiveVoiceBridgeDeps) {}

  handleUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): boolean => {
    let parsed: URL;
    try {
      parsed = new URL(request.url ?? "/", "http://live-voice");
    } catch {
      return false;
    }
    if (parsed.pathname !== VOICE_LIVE_WS_PATH) return false;

    // Prevent unhandled socket 'error' events from crashing Node if the client resets during auth.
    const onSocketError = () => {
      socket.destroy();
    };
    socket.on("error", onSocketError);

    const origin = request.headers.origin;
    if (origin && !this.deps.trustedOrigin(origin)) {
      rejectUpgrade(socket, 403, "Forbidden");
      return true;
    }

    const botId = parsed.searchParams.get("botId")?.trim() ?? "";
    const screen = parsed.searchParams.get("screen") === "1";
    // Disconnecting must stop screen control, even if a client requests call recovery.
    if ((!botId && !screen) || (screen && parsed.searchParams.has("resume"))) {
      rejectUpgrade(socket, 400, "Bad Request");
      return true;
    }
    const rawCallId = parsed.searchParams.get("callId")?.trim();
    if (rawCallId && !SAFE_ID_PATTERN.test(rawCallId)) {
      rejectUpgrade(socket, 400, "Bad Request");
      return true;
    }
    const rawSpaceId = parsed.searchParams.get("spaceId")?.trim();
    if (rawSpaceId && !SAFE_ID_PATTERN.test(rawSpaceId)) {
      rejectUpgrade(socket, 400, "Bad Request");
      return true;
    }
    if (this.pendingUpgrades >= MAX_PENDING_UPGRADES) {
      rejectUpgrade(socket, 503, "Service Unavailable");
      return true;
    }

    const callId = rawCallId || newClientId();
    const language = parsed.searchParams.get("language")?.trim() || undefined;
    const spaceId = rawSpaceId || undefined;
    const rawResume = parsed.searchParams.get("resume");
    const resume = rawResume === "offer" || rawResume === "return" ? rawResume : undefined;

    const rawPlayer = parsed.searchParams.get("player");
    const player = LIVE_VOICE_PLAYERS.find((name) => name === rawPlayer);

    let fetchReq: Request;
    try {
      fetchReq = toFetchRequest(request, spaceId);
    } catch {
      rejectUpgrade(socket, 400, "Bad Request");
      return true;
    }

    this.pendingUpgrades += 1;
    let settled = false;
    const finishPending = () => {
      if (settled) return false;
      settled = true;
      this.pendingUpgrades = Math.max(0, this.pendingUpgrades - 1);
      clearTimeout(authTimer);
      socket.off("close", onEarlyClose);
      return true;
    };
    const onEarlyClose = () => {
      finishPending();
    };
    socket.once("close", onEarlyClose);
    const authTimer = setTimeout(() => {
      if (finishPending()) rejectUpgrade(socket, 504, "Gateway Timeout");
    }, AUTH_TIMEOUT_MS);

    void this.deps
      .authenticate(fetchReq)
      .then(async (actor) => {
        const returning = actor && resume === "return";
        const call = returning ? await this.callToReturnTo(actor, botId, callId) : undefined;
        if (!finishPending() || socket.destroyed) return;
        if (!actor) {
          rejectUpgrade(socket, 401, "Unauthorized");
          return;
        }
        if (returning) {
          socket.off("error", onSocketError);
          // A browser is told why only over an open socket.
          this.wss.handleUpgrade(request, socket, head, (ws) => this.takeBack(ws, call));
          return;
        }
        const current = this.userSessions.get(actor.userId) ?? 0;
        if (current >= MAX_SESSIONS_PER_USER) {
          rejectUpgrade(socket, 429, "Too Many Requests");
          return;
        }
        socket.off("error", onSocketError);
        this.wss.handleUpgrade(request, socket, head, (ws) => {
          void this.runSession(ws, actor, {
            botId,
            callId,
            language,
            resume,
            player,
            screen,
          });
        });
      })
      .catch(() => {
        if (finishPending()) rejectUpgrade(socket, 500, "Internal Server Error");
      });

    return true;
  };

  async close(): Promise<void> {
    const closers = [...this.active];
    await Promise.allSettled(closers.map((close) => close()));
    this.wss.close();
  }

  private async callToReturnTo(
    actor: Actor,
    botId: string,
    callId: string,
  ): Promise<LiveVoiceCall | undefined> {
    const call = this.calls.get(callKey(actor, callId));
    if (!call || call.botId !== botId || call.actor.spaceId !== actor.spaceId) return undefined;
    return (await call.refusal()) ? undefined : call;
  }

  /** The call goes to whoever has its secret, which only the device that started it was given. */
  private takeBack(ws: WebSocket, call: LiveVoiceCall | undefined): void {
    ws.on("error", () => undefined);
    const refuse = () => {
      ws.send(
        JSON.stringify({ type: "closed", error: CALL_OVER } satisfies LiveVoiceServerMessage),
      );
      ws.close(1000);
    };
    if (!call) {
      refuse();
      return;
    }
    const timer = setTimeout(() => ws.terminate(), RETURN_TIMEOUT_MS);
    ws.once("close", () => clearTimeout(timer));
    ws.once("message", (data) => {
      clearTimeout(timer);
      const message = parseJsonObject(data.toString());
      if (message?.type === "return" && call.device.accepts(message.token)) {
        call.device.takeBack(ws, message.received);
      } else {
        refuse();
      }
    });
  }

  private async runSession(
    ws: WebSocket,
    actor: Actor,
    params: {
      botId: string;
      callId: string;
      language?: string;
      resume?: LiveVoiceResume;
      player?: LiveVoicePlayer;
      screen: boolean;
    },
  ): Promise<void> {
    const log = getLogger();
    const controller = new AbortController();
    let model: LiveVoiceModel | undefined;
    let closed = false;
    let hasUserSpoken = false;
    let nextTyped = -Infinity;
    let selecting = false;
    let screenAudio: ((payload: string) => void) | undefined;
    let screen: ReturnType<typeof liveScreenSession> | undefined;
    /** What a call about the screen gets from its device. */
    let takeScreenMessage: ((message: LiveVoiceClientMessage) => void) | undefined;
    /** When the caller last said words, rather than made a sound. */
    let wordsAt = 0;
    let delegations: LiveVoiceDelegations | undefined;
    let ending: LiveVoiceEnding | undefined;
    /** Files the end the bot asked for, once the call is over. */
    let recordEnd: (() => Promise<void>) | undefined;
    // Wait to request speech instead of buffering audio while microphone permission is pending.
    let openingInstruction: string | undefined;
    const playbackReady = () => {
      if (!openingInstruction || !model) return;
      const instruction = openingInstruction;
      openingInstruction = undefined;
      model.instruct(instruction);
    };
    const floor = new LiveVoiceFloor();
    const playback = new LiveVoicePlayback();
    let provider: string | undefined;
    /** Chat writes of the call, one after another so they keep the order of the conversation. */
    let transcriptChain = Promise.resolve();

    this.userSessions.set(actor.userId, (this.userSessions.get(actor.userId) ?? 0) + 1);
    const releaseUserSlot = () => {
      const remaining = (this.userSessions.get(actor.userId) ?? 1) - 1;
      if (remaining <= 0) this.userSessions.delete(actor.userId);
      else this.userSessions.set(actor.userId, remaining);
    };

    const device = new LiveVoiceDevice(ws, params.resume === "offer", {
      audio: (payload) => {
        if (params.screen) return takeScreenMessage?.({ type: "audio", payload });
        playbackReady();
        model?.appendAudio(payload);
      },
      other: (message) => {
        if (message.type === "playback_ready") playbackReady();
        else if (message.type === "gap") playback.callerHeardGap(message.ms, message.lateMs);
        else takeScreenMessage?.(message);
      },
      away: () => {
        log.info("live voice device out of reach");
        floor.hold();
      },
      back: ({ catchUpMs, missedMs, replayMs, unheard, awaited }) => {
        delegations?.disconnected();
        const missed = replayMs ? "replayed" : unheard === undefined ? "nothing" : "to tell";
        log.info("live voice device back", { missed, missedMs, catchUpMs });
        floor.release({ catchUpMs, replayMs });
        if (unheard === undefined) return;
        const backAt = Date.now();
        const tell = (lines: string) => model?.instruct(LIVE_VOICE_TOOL_REPLIES.missedWords(lines));
        floor.speak({
          say: () => {
            // Loud is not enough: wind and traffic are too. The model has heard it by now.
            const spoke = wordsAt >= backAt;
            const told = !spoke ? "all" : awaited === undefined ? "nothing" : "what they asked for";
            log.info("live voice missed speech", { told, missedMs });
            if (!spoke) tell(unheard);
            else if (awaited !== undefined) {
              floor.speak({ say: () => tell(awaited), unprompted: true, stillTrue: () => true });
            }
          },
          // A model in the middle of a story would go on with it and leave the gap.
          unprompted: false,
          stillTrue: () => true,
        });
      },
      hungUp: () => void cleanup(),
    });
    const key = callKey(actor, params.callId);

    const cleanup = async (error?: string, farewell?: string) => {
      if (closed) return;
      // Reports the last unfinished lines before it returns, so they still reach the chat.
      const closing = model?.close();
      const providerClosed = closing && bestEffort("live-voice.close-provider", closing);
      closed = true;
      // Only a player that reports gaps tells a smooth call from one nobody measured.
      const played = params.player && playback.summary();
      if (played) log.info("live voice playback", { player: params.player, provider, ...played });
      delegations?.end();
      ending?.stop();
      floor.end();
      // A hung up call stops acting on the screen at once.
      if (!providerClosed || params.screen) controller.abort();
      this.active.delete(closeForShutdown);
      if (this.calls.get(key)?.device === device) this.calls.delete(key);
      releaseUserSlot();
      await bestEffort("live-voice.flush-transcripts", transcriptChain);
      // Before the device leaves: it would report the end as the caller's.
      if (recordEnd) await bestEffort("live-voice.record-end", recordEnd());
      device.close({ ...(error ? { error } : {}), ...(farewell ? { farewell } : {}) });
      await providerClosed;
      // Last: aborting drops the provider's connection, and with it an orderly close.
      controller.abort();
    };

    const closeForShutdown = () => cleanup("Server is restarting.");
    this.active.add(closeForShutdown);

    try {
      const setup = !params.botId
        ? undefined
        : await runAsTenant(actor, async () => {
            const target = await this.deps.resolveBotThread(actor, params.botId);
            if (!target) {
              throw new Error("Live voice is only available in one-to-one bot chats.");
            }
            if (this.deps.assertCanSend) {
              await this.deps.assertCanSend(actor, target.botId);
            }
            const bot = await this.deps.prisma.bot.findFirst({
              where: { id: target.botId, spaceId: actor.spaceId },
              select: { id: true, name: true, instructions: true, voiceId: true },
            });
            if (!bot) throw new Error("Bot not found.");
            const [user, opening, recent] = await Promise.all([
              this.deps.prisma.user.findUnique({
                where: { id: actor.userId },
                select: { timezone: true },
              }),
              loadLiveVoiceOpening(this.deps.prisma, {
                threadId: target.threadId,
                callId: params.callId,
              }),
              params.screen
                ? ""
                : bestEffort(
                    "live-voice.recent-chat",
                    loadRecentVoiceChat(
                      this.deps.prisma,
                      target.threadId,
                      actor.userId,
                      target.botId,
                    ),
                  ),
            ]);
            const chat = opening ? "" : (recent ?? "");
            const prompt = {
              screen: params.screen,
              botName: bot.name,
              botInstructions: bot.instructions,
            };

            const caller = { timeZone: user?.timezone, language: params.language };
            /** The facts of the call, for its first session or for one that takes over. */
            const callContext = (goingOn?: { said: string; working: boolean }) =>
              [liveVoiceCallContext(new Date(), caller, goingOn), opening?.context]
                .filter(Boolean)
                .join("\n\n");
            return {
              callContext,
              chat,
              bot,
              threadId: target.threadId,
              voiceId: bot.voiceId || undefined,
              instructions: liveVoiceInstructions(prompt),
              delegation: params.screen
                ? undefined
                : {
                    instructions: liveVoiceDelegationInstructions(prompt),
                    context: callContext(),
                  },
              opening,
            };
          });

      const persistTranscript = (speaker: "user" | "bot", text: string) => {
        if (!setup) return;
        const trimmed = text.trim();
        if (!trimmed) return;
        const blocks = [{ kind: "text" as const, text: trimmed }];
        transcriptChain = transcriptChain.then(() =>
          bestEffort(
            "live-voice.persist-transcript",
            runAsTenant(actor, async () => {
              const target = await this.deps.resolveBotThread(actor, params.botId);
              if (!target || target.threadId !== setup.threadId) return;
              const committed = await this.deps.prisma.$transaction(async (tx) => {
                const message = await createThreadMessageInTransaction(tx, {
                  threadId: setup.threadId,
                  role: speaker,
                  botId: speaker === "bot" ? setup.bot.id : undefined,
                  authorUserId: speaker === "user" ? actor.userId : undefined,
                  blocks,
                  clientNonce: callClientNonce(params.callId),
                });
                const event = await appendEventInTransaction(tx, {
                  spaceId: actor.spaceId,
                  threadId: setup.threadId,
                  botId: setup.bot.id,
                  type: "thread.message.created",
                  payload: {
                    messageId: message.id,
                    role: speaker,
                    blocks,
                    callId: params.callId,
                  },
                });
                return { event };
              });
              await this.deps.events.notify(setup.threadId, committed.event.seq);
            }),
          ).then(() => undefined),
        );
      };

      /** Re-verifies bot access and the teaching guard before delegating; says why when refused. */
      const refusal = async (): Promise<string | undefined> => {
        if (!setup) return "Chat unavailable.";
        try {
          await runAsTenant(actor, async () => {
            const target = await this.deps.resolveBotThread(actor, params.botId);
            if (!target || target.threadId !== setup.threadId) {
              throw new Error("You no longer have access to this chat.");
            }
            if (this.deps.assertCanSend) {
              await this.deps.assertCanSend(actor, setup.bot.id);
            }
          });
          return undefined;
        } catch (error) {
          return error instanceof Error ? error.message : "Action refused.";
        }
      };

      const answer = (callId: string, text: string, speak: boolean, optional = false) =>
        model?.answer(callId, text, speak, optional);
      const hangUpAfterWords = (stillTrue: () => boolean) =>
        floor.speak({ say: () => void cleanup(), unprompted: true, stillTrue });
      // A reply can wait behind other speech long after the caller lost access.
      let delivery = Promise.resolve();
      const runs =
        !setup || params.screen
          ? undefined
          : new LiveVoiceRuns(
              this.deps,
              actor,
              { threadId: setup.threadId, botId: setup.bot.id, voiceCallId: params.callId },
              (callId, news, stillTrue) => {
                const said = liveVoiceNewsText(news);
                // Not even silently: the model can decide to say what it only had to know.
                if (delegations && repeatsLiveModel(news, delegations.acknowledged)) return;
                if (news.kind === "joined") {
                  answer(callId, said, false);
                  return;
                }
                const last = !runs?.follows(callId);
                floor.speak({
                  say: () => {
                    delivery = delivery.then(async () => {
                      if (closed || !stillTrue()) return;
                      const denied = await refusal();
                      if (denied) return cleanup("Check the chat before continuing this call.");
                      if (closed || !stillTrue()) return;
                      if (!delegations || news.kind !== "answer") {
                        answer(callId, said, true);
                      } else {
                        // Only now is it clear what the model has said itself meanwhile.
                        const heard = delegations.heardSince(callId);
                        const { resultFor } = LIVE_VOICE_DELEGATION_REPLIES;
                        answer(callId, resultFor(news.request, said, heard), true, heard);
                      }
                      if (last) delegations?.settled(callId);
                    });
                  },
                  unprompted: !repliesToCaller(news),
                  stillTrue,
                });
              },
              (end) => {
                // Words on their way to the bot are newer than its wish to end the call.
                if (!sendingWords) ending?.request(end);
              },
              controller.signal,
            );
      if (setup && runs) {
        const { threadId, bot } = setup;
        const ends = new LiveVoiceEnding({
          sayFarewell: ({ callId, farewell }, stillTrue) => {
            if (delegations?.saidGoodbye) return;
            const say = () => answer(callId, farewell, true);
            floor.speak({ say, unprompted: false, stillTrue });
          },
          hangUpAfterWords,
          askAgain: ({ callId }) => takeWords(callId),
        });
        ending = ends;
        recordEnd = async () => {
          if (!ends.pending) return;
          const { run, title } = ends.pending;
          const source = { ...run, spaceId: actor.spaceId, threadId, botId: bot.id };
          // The live voice has said the farewell, so no device should.
          const end = { title, farewell: "" };
          await runAsTenant(actor, () => recordCallEnd(this.deps, source, params.callId, end));
        };
      }
      let sendingWords = 0;

      /** Sends words to the bot after the lines already said, and follows the work on them. */
      const handOver = async (callId: string, words: string) => {
        if (!setup || !runs) return;
        sendingWords += 1;
        device.send({ type: "phase", phase: "thinking" });
        try {
          const sending = transcriptChain.then(async () => {
            const refused = await refusal();
            if (refused) return { refused };
            return this.sendToBot(actor, setup.bot.id, setup.threadId, params.callId, words);
          });
          transcriptChain = bestEffort("live-voice.send-words", sending).then(() => undefined);
          const sent = await sending;
          if ("refused" in sent) {
            await cleanup(sent.refused);
          } else if (sent.runId) {
            const { messageId, runId, taskId } = sent;
            await runs.follow({ callId, text: words, messageId, runId, joined: !taskId });
          } else {
            answer(callId, liveVoiceNewsText({ kind: "queued" }), true);
          }
        } catch (error) {
          const message = error instanceof ClientError ? error.message : "Could not reach the bot.";
          answer(callId, LIVE_VOICE_TOOL_REPLIES.handoffFailed(message), true);
        } finally {
          sendingWords -= 1;
        }
      };

      const delegated = new LiveVoiceDelegations({
        record: persistTranscript,
        send: handOver,
        underWay: () => sendingWords > 0 || !!runs?.working,
        answer,
        waiting: () => {
          if (sendingWords > 0 || runs?.unanswered) {
            device.send({ type: "phase", phase: "thinking" });
          }
        },
        hangUp: (error) => void cleanup(error),
        hangUpAfterWords,
      });

      const handleBotTool = async (event: Extract<RealtimeVoiceEvent, { type: "tool_call" }>) => {
        const { callId: toolCallId, name, currentResponse, signal } = event;
        const args = parseJsonObject(event.arguments) ?? {};

        if (name === "end_call") {
          const farewell = typeof args.farewell === "string" ? args.farewell.trim() : undefined;
          answer(toolCallId, LIVE_VOICE_TOOL_REPLIES.callEnded, false);
          setTimeout(() => {
            void cleanup(undefined, farewell);
          }, 1_500);
          return;
        }

        if (params.screen && name === "screen" && screen && hasUserSpoken) {
          const result = await screen.tool(args, currentResponse, signal);
          if (signal?.aborted) return;
          answer(toolCallId, result ?? SCREEN_REPLIES.stale, result !== undefined);
          return;
        }
        if (params.screen || name !== "ask_bot") {
          answer(toolCallId, LIVE_VOICE_TOOL_REPLIES.unknownTool(name), true);
          return;
        }

        if (!hasUserSpoken) {
          answer(toolCallId, LIVE_VOICE_TOOL_REPLIES.waitForCaller, true);
          return;
        }

        const requestText = typeof args.request === "string" ? args.request.trim() : "";
        if (!requestText) {
          answer(toolCallId, LIVE_VOICE_TOOL_REPLIES.noRequest, true);
          return;
        }

        await handOver(toolCallId, requestText);
      };

      /** Half a sentence is no request: the rest comes when the device is back. */
      const takeWords = (callId: string) =>
        device.whenHeardOut(() => {
          if (!closed && delegations) {
            void bestEffort("live-voice.delegation", delegations.take(callId));
          }
        });

      const cutOffSpeech = () => {
        playback.cutOff();
        device.send({ type: "speech_started" });
      };

      const onProviderEvent = (event: RealtimeVoiceEvent) => {
        if (closed) return;
        switch (event.type) {
          case "audio":
            floor.modelSpoke(event.payload);
            playback.modelSpoke(event.payload, event.pauseMs);
            device.send(
              {
                type: "audio",
                payload: event.payload,
                ...(event.pauseMs === undefined ? {} : { pauseMs: event.pauseMs }),
              },
              model?.owesWords,
            );
            return;
          case "speech_partial":
            screen?.preview(event.delta);
            return;
          case "speech_started":
            screen?.begin();
            hasUserSpoken = true;
            floor.callerStarted();
            delegations?.interrupted();
            cutOffSpeech();
            return;
          case "party_speaking":
            wordsAt = Date.now();
            floor.callerSpoke();
            if (floor.stopReplay()) cutOffSpeech();
            delegations?.speaking();
            ending?.speaking();
            return;
          case "transcript": {
            const speaker = event.speaker === "party" ? "user" : "bot";
            if (speaker === "user" && (!screen || event.currentFinal)) {
              if (!hasUserSpoken) screen?.begin();
              screen?.transcript(event.text);
              hasUserSpoken = true;
            }
            if (speaker === "user") {
              wordsAt = Date.now();
              floor.callerFinished();
            }
            // A model that takes tools does not mark which lines are results.
            const awaited = speaker === "bot" && (event.relayed ?? !delegations);
            device.send({ type: "transcript", speaker, text: event.text }, awaited);
            if (!delegations) persistTranscript(speaker, event.text);
            else if (speaker === "user") delegations.heard(event.text);
            else delegations.said(event.text, event.relayed ?? false);
            // After the delegations, which hold the words that the bot may be asked about.
            if (speaker === "user") ending?.heard(event.text);
            return;
          }
          case "delegation":
            takeWords(event.callId);
            return;
          case "tool_call":
            void bestEffort("live-voice.tool-call", handleBotTool(event));
            return;
          case "closed":
            void cleanup(event.error);
            return;
          case "time_limit":
            device.send(event);
            return;
        }
      };

      model = new LiveVoiceModel({
        request: {
          onCaption: (speaker, text) => {
            if (closed) return;
            if (speaker === "agent" && hasWords(text)) delegations?.saying();
            device.send({
              type: "caption",
              speaker: speaker === "party" ? "user" : "bot",
              text: text.trim().slice(-4096),
            });
          },
          voiceId: setup?.voiceId,
          instructions:
            setup?.instructions ??
            liveVoiceInstructions({ botName: "Rakazo", screen: true, standalone: true }),
          initialHistory: setup?.chat || undefined,
          delegation: setup?.delegation,
          tools: params.screen
            ? [
                liveScreenTool(!setup),
                ...LIVE_VOICE_TOOLS.filter((tool) => tool.name === "end_call"),
              ]
            : LIVE_VOICE_TOOLS,
          language: params.language,
          audioFormat: "pcm16_24k",
          signal: controller.signal,
        },
        open: (request, account) => this.deps.openRealtime(actor, request, account),
        renewedContext: (said) => setup?.callContext({ said, working: !!runs?.working }) ?? said,
        onEvent: onProviderEvent,
      });
      const opened = await model.open();
      provider = opened.provider;
      if (closed) return;
      if (setup && !params.screen && model.delegates) delegations = delegated;
      else if (setup?.chat && !model.session?.historySeeded)
        model.session?.appendText?.(setup.chat, false);

      if (params.screen) {
        takeScreenMessage = (parsed) => {
          if (closed) return;
          if (!screen) {
            const session = model?.session;
            const devices = this.deps.userDevices;
            if (
              selecting ||
              parsed.type !== "screen" ||
              typeof parsed.target?.liveGrant !== "string" ||
              !parsed.target.liveGrant ||
              parsed.target.liveGrant.length > 64 ||
              (parsed.target?.alternateApp !== undefined &&
                typeof parsed.target.alternateApp !== "string") ||
              !devices ||
              !session?.appendText ||
              typeof parsed.target?.app !== "string" ||
              typeof parsed.target.deviceId !== "string" ||
              (parsed.target.selection !== undefined &&
                (typeof parsed.target.selection !== "string" ||
                  parsed.target.selection.length > 512))
            ) {
              void cleanup("Screen control is unavailable.");
              return;
            }
            selecting = true;
            const target = parsed.target;
            const authorize = async () => {
              if (!setup)
                return !!(await liveScreenApprovalId(
                  this.deps.prisma,
                  devices,
                  actor,
                  undefined,
                  target,
                ));
              const [thread, grant] = await Promise.all([
                this.deps.resolveBotThread(actor, setup.bot.id),
                liveScreenApprovalId(this.deps.prisma, devices, actor, setup.bot.id, target),
                this.deps.assertCanSend?.(actor, setup.bot.id),
              ]);
              return Boolean(grant && thread?.threadId === setup.threadId);
            };
            void runAsTenant(actor, async () => {
              if (!(await authorize())) throw new LiveScreenDenied();
              if (closed) return;
              const candidate = liveScreenSession({
                devices,
                actor,
                botId: setup?.bot.id ?? newClientId(),
                botName: setup?.bot.name,
                onApp: setup ? undefined : (name) => device.send({ type: "active_app", name }),
                onDirect: !setup && session.interrupt ? () => session.interrupt?.() : undefined,
                onResult: (text) => device.send({ type: "transcript", speaker: "bot", text }),
                target,
                signal: controller.signal,
                authorize,
                highlight: (label, window) => device.send({ type: "highlight", label, window }),
                approval: (action) => device.send({ type: "approval", action }),
                image: session.appendImage?.bind(session),
                context: (text) => session.appendText?.(SCREEN_REPLIES.context(text), false),
                refused: (error) => void cleanup(error.message),
              });
              screenAudio = await candidate.openAudio(this.deps.realtime, (payload) =>
                session.appendAudio(payload),
              );
              if (closed) return;
              screen = candidate;
              device.start(params.callId, opened.provider, true);
            }).catch((error) =>
              cleanup(
                error instanceof ClientError ? error.message : "Screen control is unavailable.",
              ),
            );
            return;
          }
          if (
            parsed.type === "decision" &&
            typeof parsed.id === "string" &&
            typeof parsed.allow === "boolean"
          ) {
            screen.decide(parsed.id, parsed.allow);
            return;
          }
          if (parsed.type === "recognizing" && !setup && typeof parsed.turn === "number") {
            screen.prepare(parsed.turn);
            return;
          }
          if (
            parsed.type === "text" &&
            typeof parsed.text === "string" &&
            parsed.text.trim() &&
            parsed.text.length <= 2000
          ) {
            // Allow a quick correction, then limit sustained reads and writes to four per second.
            const now = performance.now();
            if (nextTyped > now + 250) return;
            nextTyped = Math.max(now, nextTyped) + 250;
            hasUserSpoken = true;
            model?.session?.interrupt?.();
            screen.begin(
              (direct) => {
                if (!direct && !model?.session?.appendText?.(parsed.text, true)) return;
                persistTranscript("user", parsed.text);
                device.send({ type: "text_accepted", text: parsed.text });
              },
              parsed.text,
              parsed.turn,
            );
            screen.transcript(parsed.text);
            return;
          }
          if (parsed.type === "audio") screenAudio?.(parsed.payload);
        };
        device.selectScreen();
        return;
      }
      if (setup?.opening) {
        const { context, greeting } = setup.opening;
        // A model without `delegation.context` is told both in one go.
        const told = delegations ? greeting : [context, greeting].filter(Boolean).join("\n\n");
        if (greeting) openingInstruction = told;
        else if (told) model.instruct(told);
      }

      this.calls.set(key, { actor, botId: params.botId, device, refusal });
      device.start(params.callId, opened.provider);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not start live voice.";
      log.warn("live voice session failed to start", { reason: message });
      await cleanup(message);
    }
  }

  private async sendToBot(
    actor: Actor,
    botId: string,
    threadId: string,
    callId: string,
    text: string,
  ) {
    return runAsTenant(actor, async () => {
      const sent = await this.deps.events.sendUserMessage({
        spaceId: actor.spaceId,
        threadId,
        botId,
        userId: actor.userId,
        authorUserId: actor.userId,
        blocks: [{ kind: "text", text }],
        prompt: text,
        trigger: "user",
        clientNonce: callClientNonce(callId, { live: true }),
      });
      if (sent.taskId && sent.runId) await wakeRun(this.deps.jobs, sent.runId);
      return sent;
    });
  }
}
