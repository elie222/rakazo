import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type {
  JobPublisher,
  RealtimeFanout,
  RealtimeVoiceEvent,
  RealtimeVoiceSession,
  RealtimeVoiceSessionRequest,
} from "@rakazo/adapter-kit";
import type { Actor, MessageBlock } from "@rakazo/contracts";
import type { LiveVoiceClientMessage, LiveVoiceServerMessage } from "@rakazo/contracts/voice-live";
import { VOICE_LIVE_WS_PATH } from "@rakazo/contracts/voice-live";
import { ClientError, callClientNonce, newClientId } from "@rakazo/core";
import type { Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  appendEventInTransaction,
  createThreadMessageInTransaction,
  runAsTenant,
  storedMessageBlocks,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { WebSocket } from "ws";
import { WebSocketServer } from "ws";
import type { UserDeviceGateway } from "../computers/host/user-device-protocol.js";
import { wakeRun } from "../runs/wakeups/wake-run.js";
import { LiveScreenDenied, liveScreenApprovalId, liveScreenSession } from "./live-screen.js";
import {
  LIVE_VOICE_TOOL_REPLIES,
  liveVoiceInstructions,
  SCREEN_REPLIES,
} from "./live-voice.prompt.js";
import { LIVE_SCREEN_TOOL, LIVE_VOICE_TOOLS } from "./live-voice.tool-definition.js";

const MAX_CLIENT_MESSAGE_BYTES = 512 * 1024;
const BOT_HANDOFF_TIMEOUT_MS = 45_000;
const AUTH_TIMEOUT_MS = 10_000;
const MAX_PENDING_UPGRADES = 32;
const MAX_SESSIONS_PER_USER = 2;
/** 24 kHz mono PCM16 is ~64 KB/s base64; allow 128 KB/s sustained with 256 KB burst. */
const INBOUND_AUDIO_BYTES_PER_SEC = 128 * 1024;
const INBOUND_AUDIO_BURST_BYTES = 256 * 1024;
/** Drop outbound audio frames to slow browsers if > 512 KiB is already queued. */
const MAX_CLIENT_BUFFERED_BYTES = 512 * 1024;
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
  ) => Promise<{ provider: string; session: RealtimeVoiceSession; maxDurationSeconds?: number }>;
}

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

function blockText(blocks: Prisma.JsonValue): string {
  const parsed = storedMessageBlocks({ id: "", blocks }) as MessageBlock[];
  return parsed
    .flatMap((block) => (block.kind === "text" && block.text.trim() ? [block.text.trim()] : []))
    .join(" ");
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

    const botId = parsed.searchParams.get("botId")?.trim();
    if (!botId) {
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
      .then((actor) => {
        if (!finishPending() || socket.destroyed) return;
        if (!actor) {
          rejectUpgrade(socket, 401, "Unauthorized");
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
            screen: parsed.searchParams.get("screen") === "1",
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

  private async runSession(
    ws: WebSocket,
    actor: Actor,
    params: { botId: string; callId: string; language?: string; screen: boolean },
  ): Promise<void> {
    const log = getLogger();
    const controller = new AbortController();
    let providerSession: RealtimeVoiceSession | null = null;
    let durationTimer: ReturnType<typeof setTimeout> | null = null;
    let closed = false;
    let hasUserSpoken = false;
    let nextTyped = -Infinity;
    let selecting = false;
    let screenAudio: ((payload: string) => void) | undefined;
    let screen: ReturnType<typeof liveScreenSession> | undefined;
    let transcriptChain = Promise.resolve();

    // Token bucket capping inbound audio bytes/sec per session to protect API CPU.
    let audioBudget = INBOUND_AUDIO_BURST_BYTES;
    let lastAudioAt = Date.now();
    const allowInboundAudio = (bytes: number): boolean => {
      const now = Date.now();
      audioBudget = Math.min(
        INBOUND_AUDIO_BURST_BYTES,
        audioBudget + ((now - lastAudioAt) / 1000) * INBOUND_AUDIO_BYTES_PER_SEC,
      );
      lastAudioAt = now;
      if (bytes > audioBudget) return false;
      audioBudget -= bytes;
      return true;
    };

    this.userSessions.set(actor.userId, (this.userSessions.get(actor.userId) ?? 0) + 1);
    const releaseUserSlot = () => {
      const remaining = (this.userSessions.get(actor.userId) ?? 1) - 1;
      if (remaining <= 0) this.userSessions.delete(actor.userId);
      else this.userSessions.set(actor.userId, remaining);
    };

    const sendClient = (message: LiveVoiceServerMessage) => {
      if (ws.readyState !== ws.OPEN) return;
      if (message.type === "audio" && ws.bufferedAmount > MAX_CLIENT_BUFFERED_BYTES) return;
      ws.send(JSON.stringify(message));
    };

    const cleanup = async (error?: string, farewell?: string) => {
      if (closed) return;
      closed = true;
      if (durationTimer) {
        clearTimeout(durationTimer);
        durationTimer = null;
      }
      controller.abort();
      this.active.delete(closeForShutdown);
      releaseUserSlot();
      if (providerSession) {
        const current = providerSession;
        providerSession = null;
        await bestEffort("live-voice.close-provider", current.close());
      }
      await bestEffort("live-voice.flush-transcripts", transcriptChain);
      if (ws.readyState === ws.OPEN) {
        sendClient({
          type: "closed",
          ...(error ? { error } : {}),
          ...(farewell ? { farewell } : {}),
        });
        ws.close(1000);
      }
    };

    const closeForShutdown = () => cleanup("Server is restarting.");
    this.active.add(closeForShutdown);

    ws.on("close", () => {
      void cleanup();
    });
    ws.on("error", () => {
      void cleanup();
    });

    try {
      const setup = await runAsTenant(actor, async () => {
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
        return {
          bot,
          threadId: target.threadId,
          voiceId: bot.voiceId || undefined,
          instructions: liveVoiceInstructions({
            screen: params.screen,
            botName: bot.name,
            botInstructions: bot.instructions,
          }),
        };
      });

      const persistTranscript = (speaker: "user" | "bot", text: string) => {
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

      const handleBotTool = async (
        toolCallId: string,
        name: string,
        rawArgs: string,
        currentResponse = false,
      ) => {
        const args = parseJsonObject(rawArgs) ?? {};

        if (name === "end_call") {
          const farewell = typeof args.farewell === "string" ? args.farewell.trim() : undefined;
          providerSession?.toolResult(toolCallId, LIVE_VOICE_TOOL_REPLIES.callEnded, false);
          setTimeout(() => {
            void cleanup(undefined, farewell);
          }, 1_500);
          return;
        }

        if (params.screen && name === "screen" && screen && hasUserSpoken) {
          const result = await screen.tool(args, currentResponse);
          providerSession?.toolResult(
            toolCallId,
            result ?? SCREEN_REPLIES.stale,
            result !== undefined,
          );
          return;
        }
        if (params.screen || name !== "ask_bot") {
          providerSession?.toolResult(toolCallId, LIVE_VOICE_TOOL_REPLIES.unknownTool(name), true);
          return;
        }

        if (!hasUserSpoken) {
          providerSession?.toolResult(toolCallId, LIVE_VOICE_TOOL_REPLIES.waitForCaller, true);
          return;
        }

        const requestText = typeof args.request === "string" ? args.request.trim() : "";
        if (!requestText) {
          providerSession?.toolResult(toolCallId, LIVE_VOICE_TOOL_REPLIES.noRequest, true);
          return;
        }

        // Re-verify bot access and teaching guard before delegating work.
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
        } catch (error) {
          const message = error instanceof Error ? error.message : "Action refused.";
          await cleanup(message);
          return;
        }

        sendClient({ type: "phase", phase: "thinking" });
        try {
          const reply = await this.delegateToBot(
            actor,
            setup.bot.id,
            setup.threadId,
            params.callId,
            requestText,
            controller.signal,
          );
          providerSession?.toolResult(toolCallId, reply, true);
        } catch (error) {
          const message = error instanceof Error ? error.message : "Could not reach the bot.";
          providerSession?.toolResult(
            toolCallId,
            LIVE_VOICE_TOOL_REPLIES.handoffFailed(message),
            true,
          );
        }
      };

      const onProviderEvent = (event: RealtimeVoiceEvent) => {
        if (closed) return;
        switch (event.type) {
          case "audio":
            sendClient({ type: "audio", payload: event.payload });
            return;
          case "speech_partial":
            screen?.preview(event.delta);
            return;
          case "speech_started":
            screen?.begin();
            hasUserSpoken = true;
            sendClient({ type: "speech_started" });
            return;
          case "transcript": {
            const speaker = event.speaker === "party" ? "user" : "bot";
            if (speaker === "user" && (!screen || event.currentFinal)) {
              if (!hasUserSpoken) screen?.begin();
              screen?.transcript(event.text);
              hasUserSpoken = true;
            }
            sendClient({ type: "transcript", speaker, text: event.text });
            persistTranscript(speaker, event.text);
            return;
          }
          case "tool_call":
            void bestEffort(
              "live-voice.tool-call",
              handleBotTool(event.callId, event.name, event.arguments, event.currentResponse),
            );
            return;
          case "closed":
            void cleanup(event.error);
            return;
        }
      };

      const opened = await this.deps.openRealtime(actor, {
        voiceId: setup.voiceId,
        instructions: setup.instructions,
        tools: params.screen
          ? [LIVE_SCREEN_TOOL, ...LIVE_VOICE_TOOLS.filter((tool) => tool.name === "end_call")]
          : LIVE_VOICE_TOOLS,
        language: params.language,
        audioFormat: "pcm16_24k",
        onEvent: onProviderEvent,
        signal: controller.signal,
      });
      providerSession = opened.session;

      if (closed) {
        await bestEffort("live-voice.close-after-abort", providerSession.close());
        return;
      }

      if (opened.maxDurationSeconds && opened.maxDurationSeconds > 0) {
        durationTimer = setTimeout(() => {
          void cleanup("Call duration limit reached.");
        }, opened.maxDurationSeconds * 1000);
      }

      ws.on("message", (data, isBinary) => {
        if (isBinary || closed) return;
        const frameBytes = Array.isArray(data)
          ? data.reduce((sum, chunk) => sum + chunk.byteLength, 0)
          : data.byteLength;
        // Charge the rate budget before UTF-8 decoding or JSON parsing so floods cannot burn CPU.
        if (!allowInboundAudio(frameBytes)) return;
        const parsed = parseJsonObject(data.toString()) as LiveVoiceClientMessage | null;
        if (!parsed) return;
        if (parsed.type === "end") {
          void cleanup();
          return;
        }
        if (params.screen && !screen) {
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
            !providerSession?.appendText ||
            typeof parsed.target?.app !== "string" ||
            typeof parsed.target.deviceId !== "string" ||
            (parsed.target.selection !== undefined &&
              (typeof parsed.target.selection !== "string" || parsed.target.selection.length > 512))
          ) {
            void cleanup("Screen control is unavailable.");
            return;
          }
          selecting = true;
          const target = parsed.target;
          // Pin the matching row, never its decision. Recheck revocation without scanning history per frame.
          let approvalId: string | undefined;
          const authorize = async () => {
            const [thread, grant] = await Promise.all([
              this.deps.resolveBotThread(actor, setup.bot.id),
              liveScreenApprovalId(
                this.deps.prisma,
                devices,
                actor,
                setup.bot.id,
                target,
                approvalId,
              ),
              this.deps.assertCanSend?.(actor, setup.bot.id),
            ]);
            if (!grant || thread?.threadId !== setup.threadId) return false;
            approvalId = grant;
            return true;
          };
          const session = providerSession;
          void runAsTenant(actor, async () => {
            if (!(await authorize())) {
              // Dispatch by the exact approved identifier. Never transfer an alias's grant.
              if (!target.alternateApp) throw new LiveScreenDenied();
              target.app = target.alternateApp;
              if (!(await authorize())) throw new LiveScreenDenied();
            }
            if (closed) return;
            const candidate = liveScreenSession({
              devices,
              actor,
              botId: setup.bot.id,
              target,
              signal: controller.signal,
              authorize,
              highlight: (label, window) => sendClient({ type: "highlight", label, window }),
              approval: (action) => sendClient({ type: "approval", action }),
              image: session.appendImage?.bind(session),
              context: (text) => session.appendText?.(SCREEN_REPLIES.context(text), false),
              refused: (error) => void cleanup(error.message),
            });
            screenAudio = await candidate.openAudio(this.deps.realtime, (payload) =>
              session.appendAudio(payload),
            );
            if (closed) return;
            screen = candidate;
            sendClient({
              type: "ready",
              callId: params.callId,
              provider: opened.provider,
              screen: true,
            });
          }).catch((error) =>
            cleanup(
              error instanceof ClientError ? error.message : "Screen control is unavailable.",
            ),
          );
          return;
        }
        if (
          screen &&
          parsed.type === "decision" &&
          typeof parsed.id === "string" &&
          typeof parsed.allow === "boolean"
        ) {
          screen.decide(parsed.id, parsed.allow);
          return;
        }
        if (
          screen &&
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
          providerSession?.interrupt?.();
          screen.begin(() => {
            if (!providerSession?.appendText?.(parsed.text, true)) return;
            persistTranscript("user", parsed.text);
            sendClient({ type: "text_accepted", text: parsed.text });
          });
          screen.transcript(parsed.text);
          return;
        }
        if (
          parsed.type === "audio" &&
          typeof parsed.payload === "string" &&
          parsed.payload.length
        ) {
          if (params.screen) screenAudio?.(parsed.payload);
          else providerSession?.appendAudio(parsed.payload);
        }
      });

      sendClient(
        params.screen
          ? { type: "select_screen" }
          : { type: "ready", callId: params.callId, provider: opened.provider },
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not start live voice.";
      log.warn("live voice session failed to start", { reason: message });
      await cleanup(message);
    }
  }

  /**
   * Sends the delegated request through the bot's real thread/run pipeline and waits for the
   * finished bot reply (or timeout) so the live voice model can speak it back.
   */
  private async delegateToBot(
    actor: Actor,
    botId: string,
    threadId: string,
    callId: string,
    requestText: string,
    signal: AbortSignal,
  ): Promise<string> {
    const sent = await runAsTenant(actor, () =>
      this.deps.events.sendUserMessage({
        spaceId: actor.spaceId,
        threadId,
        botId,
        userId: actor.userId,
        authorUserId: actor.userId,
        blocks: [{ kind: "text", text: requestText }],
        prompt: requestText,
        trigger: "user",
        clientNonce: callClientNonce(callId),
      }),
    );
    // Only wait on the run if this message created a fresh run (taskId is set);
    // otherwise the message was queued behind work already holding the chat.
    if (!sent.taskId || !sent.runId) {
      return LIVE_VOICE_TOOL_REPLIES.queued;
    }
    await wakeRun(this.deps.jobs, sent.runId);
    const runId = sent.runId;

    return new Promise<string>((resolve) => {
      let settled = false;
      let unsubscribe: (() => Promise<void>) | undefined;
      const finish = (answer: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        if (unsubscribe) void bestEffort("live-voice.unsubscribe-thread", unsubscribe());
        resolve(answer);
      };
      const onAbort = () => finish(LIVE_VOICE_TOOL_REPLIES.callEndedEarly);
      signal.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(
        () => finish(LIVE_VOICE_TOOL_REPLIES.stillWorking),
        BOT_HANDOFF_TIMEOUT_MS,
      );

      const checkRun = async () => {
        const run = await runAsTenant(actor, () =>
          this.deps.prisma.run.findFirst({
            where: { id: runId },
            select: { status: true },
          }),
        );
        if (!run) return;
        if (run.status === "waiting_input" || run.status === "waiting_takeover") {
          finish(LIVE_VOICE_TOOL_REPLIES.needsApproval);
          return;
        }
        if (run.status === "failed" || run.status === "cancelled") {
          finish(LIVE_VOICE_TOOL_REPLIES.actionFailed);
          return;
        }
        if (run.status === "completed") {
          const latest = await runAsTenant(actor, () =>
            this.deps.prisma.message.findFirst({
              where: { threadId, role: "bot", runId },
              orderBy: { createdAt: "desc" },
              select: { blocks: true },
            }),
          );
          const text = latest ? blockText(latest.blocks) : "";
          finish(text || LIVE_VOICE_TOOL_REPLIES.done);
        }
      };

      void this.deps.realtime
        .subscribe(`thread:${threadId}`, () => {
          if (!settled) void bestEffort("live-voice.check-run", checkRun());
        })
        .then((unsub) => {
          unsubscribe = unsub;
          if (settled) void bestEffort("live-voice.unsubscribe-late", unsub());
          else void bestEffort("live-voice.check-run-initial", checkRun());
        })
        .catch(() => {
          finish(LIVE_VOICE_TOOL_REPLIES.sentToChat);
        });
    });
  }
}
