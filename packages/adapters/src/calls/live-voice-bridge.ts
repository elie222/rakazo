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
import { callClientNonce, newClientId } from "@rakazo/core";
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
import { wakeRun } from "../runs/wakeups/wake-run.js";
import { liveVoiceInstructions } from "./live-voice.prompt.js";
import { LIVE_VOICE_TOOLS } from "./live-voice.tool-definition.js";

const MAX_CLIENT_MESSAGE_BYTES = 512 * 1024;
const BOT_HANDOFF_TIMEOUT_MS = 45_000;
const CALL_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

interface LiveVoiceBridgeDeps {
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
  socket.end(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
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

  constructor(private readonly deps: LiveVoiceBridgeDeps) {}

  handleUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): boolean => {
    const parsed = new URL(request.url ?? "/", "http://live-voice");
    if (parsed.pathname !== VOICE_LIVE_WS_PATH) return false;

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
    if (rawCallId && !CALL_ID_PATTERN.test(rawCallId)) {
      rejectUpgrade(socket, 400, "Bad Request");
      return true;
    }
    const callId = rawCallId || newClientId();
    const language = parsed.searchParams.get("language")?.trim() || undefined;
    const spaceId = parsed.searchParams.get("spaceId")?.trim() || undefined;

    void this.deps
      .authenticate(toFetchRequest(request, spaceId))
      .then((actor) => {
        if (!actor) {
          rejectUpgrade(socket, 401, "Unauthorized");
          return;
        }
        this.wss.handleUpgrade(request, socket, head, (ws) => {
          void this.runSession(ws, actor, { botId, callId, language });
        });
      })
      .catch(() => {
        rejectUpgrade(socket, 500, "Internal Server Error");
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
    params: { botId: string; callId: string; language?: string },
  ): Promise<void> {
    const log = getLogger();
    const controller = new AbortController();
    let providerSession: RealtimeVoiceSession | null = null;
    let durationTimer: ReturnType<typeof setTimeout> | null = null;
    let closed = false;
    let hasUserSpoken = false;

    const sendClient = (message: LiveVoiceServerMessage) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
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
      if (ws.readyState === ws.OPEN) {
        sendClient({
          type: "closed",
          ...(error ? { error } : {}),
          ...(farewell ? { farewell } : {}),
        });
        ws.close(1000);
      }
      if (providerSession) {
        const current = providerSession;
        providerSession = null;
        await bestEffort("live-voice.close-provider", current.close());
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
            botName: bot.name,
            botInstructions: bot.instructions,
          }),
        };
      });

      const persistTranscript = async (speaker: "user" | "bot", text: string) => {
        const trimmed = text.trim();
        if (!trimmed) return;
        const blocks = [{ kind: "text" as const, text: trimmed }];
        await bestEffort(
          "live-voice.persist-transcript",
          runAsTenant(actor, async () => {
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
                payload: { messageId: message.id, role: speaker, blocks },
              });
              return { event };
            });
            await this.deps.events.notify(setup.threadId, committed.event.seq);
          }),
        );
      };

      const handleBotTool = async (toolCallId: string, name: string, rawArgs: string) => {
        const args = parseJsonObject(rawArgs) ?? {};

        if (name === "end_call") {
          const farewell = typeof args.farewell === "string" ? args.farewell.trim() : undefined;
          providerSession?.toolResult(toolCallId, "Call ended.", false);
          setTimeout(() => {
            void cleanup(undefined, farewell);
          }, 1_500);
          return;
        }

        if (name !== "ask_bot") {
          providerSession?.toolResult(toolCallId, `Unknown tool: ${name}`, true);
          return;
        }

        if (!hasUserSpoken) {
          providerSession?.toolResult(
            toolCallId,
            "Wait for the caller to speak before starting bot work.",
            false,
          );
          return;
        }

        const requestText = typeof args.request === "string" ? args.request.trim() : "";
        if (!requestText) {
          providerSession?.toolResult(toolCallId, "No request provided.", true);
          return;
        }

        sendClient({ type: "phase", phase: "thinking" });
        try {
          if (this.deps.assertCanSend) {
            await runAsTenant(actor, () => this.deps.assertCanSend!(actor, setup.bot.id));
          }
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
          providerSession?.toolResult(toolCallId, `Tool handoff failed: ${message}`, true);
        }
      };

      const onProviderEvent = (event: RealtimeVoiceEvent) => {
        if (closed) return;
        switch (event.type) {
          case "audio":
            sendClient({ type: "audio", payload: event.payload });
            return;
          case "speech_started":
            sendClient({ type: "speech_started" });
            return;
          case "transcript": {
            const speaker = event.speaker === "party" ? "user" : "bot";
            if (speaker === "user") hasUserSpoken = true;
            sendClient({ type: "transcript", speaker, text: event.text });
            void persistTranscript(speaker, event.text);
            return;
          }
          case "tool_call":
            void bestEffort(
              "live-voice.tool-call",
              handleBotTool(event.callId, event.name, event.arguments),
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
        tools: LIVE_VOICE_TOOLS,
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
        const parsed = parseJsonObject(data.toString()) as LiveVoiceClientMessage | null;
        if (!parsed) return;
        if (
          parsed.type === "audio" &&
          typeof parsed.payload === "string" &&
          parsed.payload.length
        ) {
          providerSession?.appendAudio(parsed.payload);
        } else if (parsed.type === "end") {
          void cleanup();
        }
      });

      sendClient({ type: "ready", callId: params.callId, provider: opened.provider });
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
      return "Your request is queued in the chat.";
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
      const onAbort = () => finish("The call ended before the bot finished.");
      signal.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(
        () => finish("The bot is still working on that in the chat."),
        BOT_HANDOFF_TIMEOUT_MS,
      );

      const checkRun = async () => {
        const run = await runAsTenant(actor, () =>
          this.deps.prisma.run.findFirst({
            where: { id: runId },
            select: { status: true, errorMessage: true },
          }),
        );
        if (!run) return;
        if (run.status === "waiting_input" || run.status === "waiting_takeover") {
          finish("I need your approval or answer in the chat to finish that.");
          return;
        }
        if (run.status === "failed" || run.status === "cancelled") {
          finish(run.errorMessage || "That action could not be completed.");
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
          finish(text || "Done.");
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
          finish("Sent to the chat.");
        });
    });
  }
}
