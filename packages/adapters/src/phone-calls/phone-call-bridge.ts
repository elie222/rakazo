import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type {
  JobPublisher,
  PhoneMediaEvent,
  RealtimeFanout,
  RealtimeVoiceEvent,
  RealtimeVoiceSession,
  RealtimeVoiceSessionRequest,
} from "@rakazo/adapter-kit";
import { phoneCallRecoverJob } from "@rakazo/adapter-kit";
import type { PhoneCallLine } from "@rakazo/contracts";
import { abortableDelay, detectCallOptOut, retry } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { LeaseHeldError, runAsSystem, withLease } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { WebSocket } from "ws";
import { WebSocketServer } from "ws";
import {
  CALL_AGENT_OPT_OUT_NOTICE,
  CALL_AGENT_TIME_WARNING,
  CALL_AGENT_TOOL_REPLIES,
  callAgentInstructions,
  callAgentUserMessage,
} from "./call-agent.prompt.js";
import { CALL_AGENT_TOOLS } from "./call-agent.tool-definition.js";
import { readPhoneCallFacts, readPhoneCallLines } from "./phone-call-readers.js";
import type { PhoneCallService } from "./phone-call-service.js";
import {
  PHONE_CALL_LEASE_MS,
  PHONE_CALL_ROUTES,
  phoneCallLeaseKey,
  phoneCallRecoverAt,
  phoneCallTokenMatches,
  phoneCallTopic,
} from "./phone-call-service.js";

/** The call's owner, whose voice connection the call agent speaks through. */
export type PhoneCallOwner = { userId: string; spaceId: string; botId: string };

export interface PhoneCallBridgeDeps {
  prisma: PrismaClient;
  jobs: JobPublisher;
  realtime?: Pick<RealtimeFanout, "subscribe">;
  service: PhoneCallService;
  /** Opens a realtime session on the owner's voice connection. */
  openRealtime(
    owner: PhoneCallOwner,
    request: Omit<RealtimeVoiceSessionRequest, "apiKey">,
  ): Promise<RealtimeVoiceSession>;
}

const START_TIMEOUT_MS = 10_000;
/** Media that arrives while the call agent starts, about ten seconds of it, is kept for it. */
const EARLY_EVENTS = 500;
const TAKE_LEASE_ATTEMPTS = 10;
/** Lets the call agent's goodbye play out before the line drops. */
const GOODBYE_MS = 2_500;
/** Maximum grace period after a transcript opt-out before the bridge forces a hang-up. */
const OPT_OUT_HANGUP_MS = 6_000;
const DEFAULT_OPT_OUT_OUTCOME =
  "That person asked not to be called again and was added to the Do Not Call list.";
const UNSAVED_OPT_OUT_OUTCOME =
  "That person asked not to be called again, but their number could not be added to the Do Not Call list. Do not call them again.";
const OPT_OUT_SAVE_ATTEMPTS = 4;
/** How long a hang-up waits for the far end's last words to be transcribed. */
const LAST_WORDS_MS = 3_000;

type MediaListener = (event: PhoneMediaEvent) => void;
/** Starts or stops handing the socket's media events to `listener`; held ones go first. */
type ListenMedia = (listener: MediaListener | undefined) => void;

type LoadedCall = {
  id: string;
  spaceId: string;
  userId: string;
  botId: string;
  threadId: string;
  status: string;
  externalId: string | null;
  toNumber: string;
  toLabel: string;
  goal: string;
  facts: unknown;
  language: string | null;
  transcript: unknown;
  streamTokenHash: string;
  maxSeconds: number;
  connectedAt: Date | null;
  createdAt: Date;
};

/**
 * Carries the media sockets of the calls this process holds. `drain` hands each one to another
 * process before this one stops.
 */
export class PhoneCallBridge {
  /** How to hand over each call this process carries. */
  private readonly live = new Map<string, () => void>();
  private readonly running = new Set<Promise<void>>();
  private draining = false;

  // Media frames are 20 ms of 8 kHz audio; anything far larger is not the provider.
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

  constructor(private readonly deps: PhoneCallBridgeDeps) {}

  /**
   * Node `upgrade` listener for the provider's media socket. Returns false for any other path,
   * so the caller can offer the request to its other sockets.
   */
  handleUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): boolean => {
    if (new URL(request.url ?? "/", "http://media").pathname !== PHONE_CALL_ROUTES.media) {
      return false;
    }
    this.wss.handleUpgrade(request, socket, head, (ws) => this.accept(ws));
    return true;
  };

  /** Takes over a provider media socket for its call, until the call or the socket ends. */
  accept(socket: WebSocket): void {
    const parse = this.deps.service.telephony.media.parse.bind(this.deps.service.telephony.media);
    let started = false;
    const timer = setTimeout(() => socket.close(1008, "no start"), START_TIMEOUT_MS);
    // The far end's first words arrive while the call agent connects, so they wait for it.
    const early: PhoneMediaEvent[] = [];
    let listener: MediaListener | undefined;
    const listen: ListenMedia = (next) => {
      listener = next;
      if (next) for (const event of early.splice(0)) next(event);
    };
    const onMessage = (data: unknown) => {
      const event = parse(String(data));
      if (!event) return;
      if (started) {
        if (listener) listener(event);
        else if (early.length < EARLY_EVENTS) early.push(event);
        return;
      }
      if (event.type !== "start") return;
      started = true;
      clearTimeout(timer);
      const finished = this.run(socket, event, listen).catch((error: unknown) => {
        getLogger().error("phone_call.bridge_failed", { error });
        socket.close(1011, "error");
      });
      this.running.add(finished);
      void finished.finally(() => {
        this.running.delete(finished);
        socket.off("message", onMessage);
      });
    };
    socket.on("message", onMessage);
    socket.once("close", () => clearTimeout(timer));
    // An unhandled socket error would throw from the emitter; it ends this call's socket only.
    socket.on("error", (error) => {
      getLogger().warn("phone_call.media_socket_error", { error });
      socket.close(1011, "error");
    });
  }

  private async run(
    socket: WebSocket,
    start: Extract<PhoneMediaEvent, { type: "start" }>,
    listen: ListenMedia,
  ) {
    // Registered before any wait, so a socket that drops during setup is noticed.
    const socketClosed = new AbortController();
    socket.once("close", () => socketClosed.abort());
    const callId = start.parameters.callId ?? "";
    const token = start.parameters.token ?? "";
    const call = await this.load(callId);
    if (!call || !phoneCallTokenMatches(token, call.streamTokenHash)) {
      socket.close(1008, "unknown call");
      return;
    }
    if (call.status === "ended") {
      // Ended, for example by the user, before the far end answered: nobody should stay on.
      await bestEffort(
        "hang up an ended call",
        this.deps.service.telephony.hangUp(start.callExternalId, AbortSignal.timeout(15_000)),
      );
      socket.close(1000, "ended");
      return;
    }
    // Media flows once the far end answers, which may be before the placing process has saved
    // the provider's id or heard the answered status.
    if (!call.externalId) {
      call.externalId = start.callExternalId;
      await this.deps.service.started(call.id, call.externalId);
    }
    if (call.status === "dialing") {
      call.connectedAt = new Date();
      await this.deps.service.answered(call, call.connectedAt);
    }
    if (socketClosed.signal.aborted) return;
    // A call deleted with its Space, user or thread gets no signal, so each renewal checks.
    let removed = false;
    // The process handing the call over may still be letting go of it.
    try {
      const handOver = await retry(
        () =>
          withLease(
            this.deps.prisma,
            phoneCallLeaseKey(call.id),
            {
              ttlMs: PHONE_CALL_LEASE_MS,
              signal: socketClosed.signal,
              onRenew: async () => {
                if (!(await this.load(call.id))) {
                  removed = true;
                  return false;
                }
                await this.deps.jobs.enqueue(phoneCallRecoverJob(call.id, phoneCallRecoverAt()));
                return true;
              },
            },
            (lease) => this.carry(socket, start.streamId, call, listen, lease.signal),
          ),
        {
          attempts: TAKE_LEASE_ATTEMPTS,
          delayMs: 500,
          retryable: (error) => error instanceof LeaseHeldError,
          signal: socketClosed.signal,
        },
      );
      // The lease is released by now, so the process the call moves to can take it.
      if (handOver) await this.handOver(call.id);
    } catch (error) {
      // The provider hung up mid-call: the status callback settles it.
      if (!socketClosed.signal.aborted) throw error;
    } finally {
      if (removed && call.externalId) {
        await bestEffort(
          "hang up a removed call",
          this.deps.service.telephony.hangUp(call.externalId, AbortSignal.timeout(15_000)),
        );
      }
    }
  }

  private async load(callId: string): Promise<LoadedCall | null> {
    if (!/^[0-9a-f-]{36}$/.test(callId)) return null;
    return runAsSystem("load a phone call for its media", () =>
      this.deps.prisma.phoneCall.findUnique({
        where: { id: callId },
        select: {
          id: true,
          spaceId: true,
          userId: true,
          botId: true,
          threadId: true,
          status: true,
          externalId: true,
          toNumber: true,
          toLabel: true,
          goal: true,
          facts: true,
          language: true,
          transcript: true,
          streamTokenHash: true,
          maxSeconds: true,
          connectedAt: true,
          createdAt: true,
        },
      }),
    );
  }

  /**
   * Bridges audio both ways and runs the call agent's tools while the lease holds. Returns true
   * when the call should move to another process.
   */
  private async carry(
    socket: WebSocket,
    streamId: string,
    call: LoadedCall,
    listen: ListenMedia,
    signal: AbortSignal,
  ): Promise<boolean> {
    // A stream that arrives while this process stops moves on before it costs a voice session.
    if (this.draining) return true;
    const { service } = this.deps;
    const codec = service.telephony.media;
    const owner = await runAsSystem("name the call's owner", () =>
      this.deps.prisma.user.findUnique({ where: { id: call.userId }, select: { name: true } }),
    );
    const userName = owner?.name?.trim() || "the person I work for";
    const transcript = readPhoneCallLines(call);
    // Only a call someone has spoken on is resuming; messages sent while it rang are delivered.
    const earlier = transcript.some((line) => line.speaker !== "user") ? transcript : [];
    const startedAt = (call.connectedAt ?? call.createdAt).getTime();
    const atMs = () => Math.max(0, Date.now() - startedAt);
    let onHold = call.status === "on_hold";
    let ended = false;
    let optOutRecorded = false;
    let deliveredUserLines = earlier.filter((line) => line.speaker === "user").length;
    let handingOver = false;
    const done = new AbortController();
    const stop = () => done.abort();
    signal.addEventListener("abort", stop, { once: true });
    // The far end hung up: what it said last may ask not to be called again, so hear it out first.
    let farEndGone = false;
    const hearOutFarEnd = () => {
      if (farEndGone || done.signal.aborted) return;
      farEndGone = true;
      if (!session || ended) {
        stop();
        return;
      }
      void bestEffort("hear the far end's last words", session.finishInput(LAST_WORDS_MS)).then(
        stop,
      );
    };
    socket.once("close", hearOutFarEnd);

    const record = (lines: PhoneCallLine[]) =>
      bestEffort("record call transcript", service.addLines(call, lines));
    const send = (message: string) => {
      if (socket.readyState === socket.OPEN) socket.send(message);
    };

    const toolCalls: Promise<void>[] = [];
    let session: RealtimeVoiceSession | undefined;
    const waitGoodbye = () => abortableDelay(GOODBYE_MS, done.signal);
    const finishAndHangUp = async (outcome: string | undefined) => {
      if (call.externalId) {
        await bestEffort(
          "hang up a finished call",
          service.telephony.hangUp(call.externalId, AbortSignal.timeout(15_000)),
        );
      }
      await service.finish(call.id, { reason: "completed", outcome });
      stop();
    };
    let optOutSaved = false;
    /** Saves the opt-out, trying again after a passing failure; false when it could not be. */
    const saveOptOut = async (reason: string | undefined, outcome: string) => {
      if (optOutSaved) return true;
      try {
        await retry(() => service.recordOptOut(call, { reason, outcome }), {
          attempts: OPT_OUT_SAVE_ATTEMPTS,
        });
      } catch (error) {
        getLogger().error("phone_call.opt_out_save_failed", { callId: call.id, error });
        await record([
          { speaker: "note", text: "Could not add to Do Not Call list", atMs: atMs() },
        ]);
        return false;
      }
      optOutSaved = true;
      await record([{ speaker: "note", text: "Added to Do Not Call list", atMs: atMs() }]);
      return true;
    };
    const handleTranscriptOptOut = async (phrase: string) => {
      const outcome = (await saveOptOut(phrase, DEFAULT_OPT_OUT_OUTCOME))
        ? DEFAULT_OPT_OUT_OUTCOME
        : UNSAVED_OPT_OUT_OUTCOME;
      if (ended || done.signal.aborted) return;
      session?.instruct(CALL_AGENT_OPT_OUT_NOTICE);
      void abortableDelay(OPT_OUT_HANGUP_MS, done.signal).then(() => {
        if (ended || done.signal.aborted) return;
        ended = true;
        toolCalls.push(
          finishAndHangUp(outcome).catch((error: unknown) =>
            getLogger().error("phone_call.opt_out_hangup_failed", { callId: call.id, error }),
          ),
        );
      });
    };
    const onEvent = (event: RealtimeVoiceEvent) => {
      switch (event.type) {
        case "audio":
          if (!onHold) send(codec.audio(streamId, event.payload));
          return;
        case "speech_started":
          if (!onHold) send(codec.clear(streamId));
          return;
        case "transcript": {
          // Hold announcements would fill the transcript before the conversation that matters.
          if (onHold) return;
          void record([{ speaker: event.speaker, text: event.text, atMs: atMs() }]);
          if (event.speaker === "party" && !optOutRecorded && !ended) {
            const match = detectCallOptOut(event.text);
            if (match.matched) {
              optOutRecorded = true;
              toolCalls.push(
                handleTranscriptOptOut(match.phrase).catch((error: unknown) =>
                  getLogger().error("phone_call.opt_out_failed", { callId: call.id, error }),
                ),
              );
            }
          }
          return;
        }
        case "tool_call":
          toolCalls.push(
            handleTool(event.callId, event.name, event.arguments).catch((error: unknown) =>
              getLogger().error("phone_call.tool_failed", { callId: call.id, error }),
            ),
          );
          return;
        case "closed":
          if (event.error)
            getLogger().warn("phone_call.session_closed", { callId: call.id, error: event.error });
          stop();
          return;
      }
    };

    const handleTool = async (toolCallId: string, name: string, rawArgs: string) => {
      const args = parseArgs(rawArgs);
      const reply = (output: string, respond: boolean) =>
        session?.toolResult(toolCallId, output, respond);
      switch (name) {
        case "press_keys": {
          const digits = typeof args.digits === "string" ? args.digits.replace(/\s/g, "") : "";
          if (!/^[0-9*#]{1,32}$/.test(digits)) {
            reply(CALL_AGENT_TOOL_REPLIES.badKeys, true);
            return;
          }
          send(codec.keys(streamId, digits));
          await record([{ speaker: "note", text: `Pressed ${digits}`, atMs: atMs() }]);
          reply(CALL_AGENT_TOOL_REPLIES.pressed, false);
          return;
        }
        case "wait_on_hold":
          onHold = true;
          send(codec.clear(streamId));
          await bestEffort("mark a call on hold", service.setStatus(call, "on_hold"));
          reply(CALL_AGENT_TOOL_REPLIES.onHold, false);
          return;
        case "person_answered":
          onHold = false;
          await bestEffort("mark a call connected", service.setStatus(call, "connected"));
          reply(CALL_AGENT_TOOL_REPLIES.personAnswered, true);
          return;
        case "ask_user": {
          const question = typeof args.question === "string" ? args.question : "";
          await bestEffort(
            "ask the user during a call",
            service.setQuestion(call, question || undefined),
          );
          reply(CALL_AGENT_TOOL_REPLIES.asked, true);
          return;
        }
        case "record_do_not_call": {
          const reason =
            typeof args.reason === "string" && args.reason.trim() ? args.reason.trim() : undefined;
          const given =
            (typeof args.outcome === "string" && args.outcome.trim()) || DEFAULT_OPT_OUT_OUTCOME;
          optOutRecorded = true;
          ended = true;
          const saved = await saveOptOut(reason, given);
          const outcome = saved ? given : UNSAVED_OPT_OUT_OUTCOME;
          reply(
            saved ? CALL_AGENT_TOOL_REPLIES.optedOut : CALL_AGENT_TOOL_REPLIES.optOutUnsaved,
            false,
          );
          await waitGoodbye();
          await finishAndHangUp(outcome);
          return;
        }
        case "end_call": {
          const outcome = typeof args.outcome === "string" ? args.outcome : undefined;
          ended = true;
          // Saved first: the other side may hang up during the goodbye, and whichever end
          // settles the call keeps it.
          if (outcome)
            await bestEffort("save a call's outcome", service.saveOutcome(call.id, outcome));
          reply(CALL_AGENT_TOOL_REPLIES.hangingUp, false);
          await waitGoodbye();
          await finishAndHangUp(outcome);
          return;
        }
        default:
          reply(CALL_AGENT_TOOL_REPLIES.unknown(name), false);
      }
    };

    try {
      session = await this.deps.openRealtime(
        { userId: call.userId, spaceId: call.spaceId, botId: call.botId },
        {
          instructions: callAgentInstructions(
            {
              userName,
              toLabel: call.toLabel,
              goal: call.goal,
              facts: readPhoneCallFacts(call),
              language: call.language ?? undefined,
            },
            earlier,
            onHold,
          ),
          tools: CALL_AGENT_TOOLS,
          language: call.language ?? undefined,
          onEvent,
          signal: done.signal,
        },
      );
    } catch (error) {
      // The line dropped or the call moved while the agent connected: nothing failed here.
      if (done.signal.aborted) return false;
      // Nobody would speak on the line: end the call rather than leave it silent.
      getLogger().warn("phone_call.voice_unavailable", { callId: call.id, error });
      if (call.externalId) {
        await bestEffort(
          "hang up a call without a voice",
          service.telephony.hangUp(call.externalId, AbortSignal.timeout(15_000)),
        );
      }
      await service.finish(call.id, {
        reason: "failed",
        outcome: "The call could not start because the voice connection was unavailable.",
      });
      return false;
    }

    // Lines the user sent since the agent last read them.
    const readUserLines = async () => {
      const fresh = await this.load(call.id);
      if (!fresh || fresh.status === "ended") {
        // Gone with its Space, or settled elsewhere: nobody should stay on the line.
        if (!fresh && call.externalId) {
          await bestEffort(
            "hang up a removed call",
            service.telephony.hangUp(call.externalId, AbortSignal.timeout(15_000)),
          );
        }
        stop();
        return;
      }
      const userLines = readPhoneCallLines(fresh).filter((line) => line.speaker === "user");
      const pending = userLines.slice(deliveredUserLines);
      deliveredUserLines = userLines.length;
      if (pending.length) {
        await bestEffort("clear the call's question", service.setQuestion(call, undefined));
        for (const line of pending) session?.instruct(callAgentUserMessage(userName, line.text));
      }
    };
    // One read at a time, so two signals never hand the agent the same line twice.
    let reading = Promise.resolve();
    const deliverUserLines = () => {
      reading = reading.then(() => bestEffort("deliver user lines to a call", readUserLines()));
      return reading;
    };
    const unsubscribe = await this.deps.realtime
      ?.subscribe(phoneCallTopic(call.id), () => {
        void deliverUserLines();
      })
      .catch(async (error: unknown) => {
        await bestEffort("close the call agent", session?.close());
        throw error;
      });
    await deliverUserLines();
    // A missed signal must not lose the user's reply for the rest of the call.
    const sweep = setInterval(() => void deliverUserLines(), PHONE_CALL_LEASE_MS / 2);

    const warnAt = call.maxSeconds * 1000 - 60_000 - atMs();
    const warning =
      warnAt > 0 ? setTimeout(() => session?.instruct(CALL_AGENT_TIME_WARNING), warnAt) : undefined;

    const handOver = () => {
      handingOver = true;
      stop();
    };
    this.live.set(call.id, handOver);
    // A drain that began while this call was being set up did not see it.
    if (this.draining) handOver();
    listen((event) => {
      if (event.type === "audio") session?.appendAudio(event.payload);
      else if (event.type === "stop") hearOutFarEnd();
    });
    try {
      if (!done.signal.aborted) {
        await new Promise<void>((resolve) =>
          done.signal.addEventListener("abort", () => resolve(), { once: true }),
        );
      }
    } finally {
      listen(undefined);
      if (warning) clearTimeout(warning);
      clearInterval(sweep);
      this.live.delete(call.id);
      await bestEffort("stop listening for call messages", unsubscribe?.());
      await Promise.allSettled(toolCalls);
      await bestEffort("close the call agent", session.close());
      if (!handingOver && socket.readyState === socket.OPEN) socket.close(1000, "done");
    }
    return handingOver && !ended;
  }

  private async handOver(callId: string): Promise<void> {
    const call = await this.load(callId);
    if (!call?.externalId || call.status === "ended") return;
    await bestEffort("hand over a phone call", this.deps.service.redirect(callId, call.externalId));
  }

  /** Before this process stops: send every call it carries to another process. */
  async drain(): Promise<void> {
    this.draining = true;
    for (const handOver of this.live.values()) handOver();
    await Promise.allSettled([...this.running]);
    this.wss.close();
  }
}

function parseArgs(raw: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
