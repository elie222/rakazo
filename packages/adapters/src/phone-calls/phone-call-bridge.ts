import { randomUUID } from "node:crypto";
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
import type { PhoneCallLine } from "@rakazo/contracts";
import { abortableDelay, retry } from "@rakazo/core";
import type { HeldLease, PrismaClient } from "@rakazo/db";
import {
  assertLeaseHeld,
  LeaseHeldError,
  LeaseLostError,
  runAsSystem,
  THREAD_LOCK_TRANSACTION_OPTIONS,
  withLease,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { WebSocket } from "ws";
import { WebSocketServer } from "ws";
import {
  CALL_AGENT_INTERRUPTED_NOTE,
  CALL_AGENT_TIME_WARNING,
  CALL_AGENT_TOOL_REPLIES,
  callAgentInstructions,
  callAgentUserMessage,
} from "./call-agent.prompt.js";
import { CALL_AGENT_TOOLS } from "./call-agent.tool-definition.js";
import { transitionPhoneCall } from "./phone-call-cards.js";
import { callToken, hashToken, phoneCallTokenMatches } from "./phone-call-identity.js";
import { readPhoneCallFacts, readPhoneCallLines } from "./phone-call-readers.js";
import {
  PHONE_CALL_LEASE_MS,
  PHONE_CALL_RECOVERY_MS,
  PHONE_MEDIA_TAIL_MS,
  phoneCallLeaseKey,
  recoverPhoneMedia,
  renewPhoneCallRecovery,
  TAKEN_OVER,
} from "./phone-call-recovery.js";
import type { PhoneCallService } from "./phone-call-service.js";
import { PHONE_CALL_ROUTES, phoneCallTopic } from "./phone-call-service.js";

/** The call's owner, whose voice connection the call agent speaks through. */
export type PhoneCallOwner = { userId: string; spaceId: string; botId: string };

export interface PhoneCallBridgeDeps {
  prisma: PrismaClient;
  jobs: JobPublisher;
  realtime?: Pick<RealtimeFanout, "subscribe">;
  service: PhoneCallService;
  onAuthenticated?: (socket: Duplex) => void;
  /** Opens a realtime session on the owner's voice connection. */
  openRealtime(
    owner: PhoneCallOwner,
    request: Omit<RealtimeVoiceSessionRequest, "apiKey">,
  ): Promise<RealtimeVoiceSession>;
}

const START_TIMEOUT_MS = 10_000;
const FRAME_MS = 20;
const BYTES_PER_MS = 8; // G.711 at 8 kHz
const LEASE_RETRY_MS = 500;
/** Lets the call agent's goodbye play out before the line drops. */
const GOODBYE_MS = 2_500;

type MediaListener = (event: PhoneMediaEvent, replay?: boolean) => void;
/** Starts or stops handing the socket's media events to `listener`; held ones go first. */
type MediaInput = {
  listen: (listener: MediaListener | undefined) => void;
  firstAudioAt?: number;
  bufferMs: number;
  overflowBytes: number;
  stopMedia: () => void;
  handoverFailed?: boolean;
  stopped: AbortSignal;
  ended: AbortSignal;
};

type LoadedCall = {
  id: string;
  spaceId: string;
  userId: string;
  botId: string;
  threadId: string;
  status: string;
  endReason: string | null;
  wakePending: boolean;
  handoverUntil: Date | null;
  externalId: string | null;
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
    this.wss.handleUpgrade(request, socket, head, (ws) =>
      this.accept(ws, () => this.deps.onAuthenticated?.(socket)),
    );
    return true;
  };

  /** Takes over a provider media socket for its call, until the call or the socket ends. */
  accept(socket: WebSocket, authenticated?: () => void): void {
    const parse = this.deps.service.telephony.media.parse.bind(this.deps.service.telephony.media);
    // Stop prevents redirects immediately. End audio only after earlier frames reach the agent.
    const stopped = new AbortController();
    const ended = new AbortController();
    let started = false;
    const timer = setTimeout(() => socket.close(1008, "no start"), START_TIMEOUT_MS);
    // The far end's first words arrive while the call agent connects, so they wait for it.
    let early: Extract<PhoneMediaEvent, { type: "audio" }>[] | undefined = [];
    let bufferedBytes = 0;
    let listener: MediaListener | undefined;
    const listen: MediaInput["listen"] = (next) => {
      listener = next;
      if (!next) return;
      for (const event of early ?? []) next(event, true);
      early = undefined;
      if (stopped.signal.aborted || socket.readyState !== socket.OPEN) ended.abort();
    };
    const stopMedia = () => {
      stopped.abort();
      if (!early?.length) ended.abort();
    };
    const input: MediaInput = {
      bufferMs: START_TIMEOUT_MS,
      overflowBytes: 0,
      listen,
      stopMedia,
      stopped: stopped.signal,
      ended: ended.signal,
    };
    const onMessage = (data: unknown) => {
      const event = parse(String(data));
      if (!event) return;
      if (started) {
        if (stopped.signal.aborted) return;
        if (event.type === "stop") {
          stopMedia();
        } else if (event.type === "playback") listener?.(event);
        else if (event.type === "audio") {
          input.firstAudioAt ??= Date.now();
          if (listener) listener(event);
          else if (early) {
            const bytes = Buffer.byteLength(event.payload, "base64");
            // Bound both payload and frame overhead. Keep overflow a single contiguous gap.
            if (
              !input.overflowBytes &&
              early.length < input.bufferMs / FRAME_MS &&
              bufferedBytes + bytes <= input.bufferMs * BYTES_PER_MS
            ) {
              early.push(event);
              bufferedBytes += bytes;
            } else input.overflowBytes += bytes;
          }
        }
        return;
      }
      if (event.type !== "start") return;
      clearTimeout(timer);
      if (this.draining) {
        socket.close(1001, "draining");
        return;
      }
      started = true;
      const finished = this.run(socket, event, input, authenticated).catch((error: unknown) => {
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
    socket.once("close", () => {
      clearTimeout(timer);
      // A dropped socket must not cancel a handover already flushing its transcript.
      if (!early?.length) ended.abort();
    });
    // An unhandled socket error would throw from the emitter; it ends this call's socket only.
    socket.on("error", (error) => {
      getLogger().warn("phone_call.media_socket_error", { error });
      socket.close(1011, "error");
    });
  }

  private async run(
    socket: WebSocket,
    start: Extract<PhoneMediaEvent, { type: "start" }>,
    input: MediaInput,
    authenticated?: () => void,
  ) {
    const { stopped, ended: mediaEnded } = input;
    const callId = start.parameters.callId ?? "";
    const token = start.parameters.token ?? "";
    const call = await this.load(callId);
    const hangUp = () =>
      bestEffort(
        "hang up an ended or removed call",
        this.deps.service.telephony.hangUp(start.callExternalId, AbortSignal.timeout(15_000)),
      );
    if (!call || !phoneCallTokenMatches(token, call.streamTokenHash)) {
      // Deleted before its stream opened.
      if (!call && phoneCallTokenMatches(token, hashToken(callToken(callId)))) await hangUp();
      socket.close(1008, "unknown call");
      return;
    }
    if (call.status === "ended" && !call.wakePending) {
      // Ended, for example by the user, before the far end answered: nobody should stay on.
      await hangUp();
      socket.close(1000, "ended");
      return;
    }
    // A verified replacement may have to wait for the old holder's final transcript writes.
    if (call.handoverUntil) input.bufferMs = PHONE_CALL_RECOVERY_MS;
    authenticated?.();
    // A server took this stream up, so the count of streams nobody took up starts again. The call
    // agent may still have to wait for the worker that asked for the stream.
    await bestEffort("renew an opened call", renewPhoneCallRecovery(this.deps, call.id));
    let media: Promise<boolean> | undefined;
    const wake = () =>
      bestEffort(
        "wake the bot after phone media",
        this.deps.service.wakeAfterMedia(call.id, call.threadId),
      );
    // The process handing the call over may still be letting go of it.
    try {
      // HTTP drain may close an upgrade while its token is being verified. An explicit
      // provider stop still wins, but a verified call can transfer without its old socket.
      if (mediaEnded.aborted && (!this.draining || stopped.aborted)) {
        if (call.wakePending) await wake();
        return;
      }
      const redirected = await retry(
        () =>
          withLease(
            this.deps.prisma,
            phoneCallLeaseKey(call.id),
            {
              ttlMs: PHONE_CALL_LEASE_MS,
              // A call deleted with its Space, user or thread gets no signal.
              onRenew: () => renewPhoneCallRecovery(this.deps, call.id),
            },
            (lease) => {
              media = this.carry(socket, start, call, input, lease);
              return media;
            },
          ),
        {
          attempts: 1 + Math.ceil(input.bufferMs / LEASE_RETRY_MS),
          delayMs: LEASE_RETRY_MS,
          retryable: (error) => error instanceof LeaseHeldError,
          signal: mediaEnded.aborted ? stopped : mediaEnded,
        },
      );
      if (redirected) return;
      // A takeover still being requested refuses the handover. If its ring was refused before this
      // process let go of the call, nothing else brings the AI back at once.
      if (input.handoverFailed && !stopped.aborted)
        await bestEffort(
          "hand over a phone call left behind",
          recoverPhoneMedia(this.deps, call.id, (lease) =>
            this.deps.service.redirect(call.id, start.callExternalId, { lease }),
          ),
        );
      await wake();
    } catch (error) {
      // The provider hung up mid-call: the status callback settles it.
      if (!mediaEnded.aborted) throw error;
    } finally {
      // Lease loss rejects withLease immediately. Drain must still join the session and its writes.
      if (media) await Promise.allSettled([media]);
      if (stopped.aborted && socket.readyState === socket.OPEN) socket.close(1000, "done");
      // Nothing else ends a call that was deleted, and closing its stream may not.
      if ((await bestEffort("look for a removed call", this.load(call.id))) === null)
        await hangUp();
    }
  }

  private async load(callId: string, lockThreadId?: string): Promise<LoadedCall | null> {
    if (!/^[0-9a-f-]{36}$/.test(callId)) return null;
    const read = (db: Pick<PrismaClient, "phoneCall">) =>
      db.phoneCall.findUnique({
        where: { id: callId },
        select: {
          id: true,
          spaceId: true,
          userId: true,
          botId: true,
          threadId: true,
          status: true,
          endReason: true,
          userHangupPending: true,
          wakePending: true,
          handoverUntil: true,
          externalId: true,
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
      });
    const call = await runAsSystem("load a phone call for its media", () => {
      if (!lockThreadId) return read(this.deps.prisma);
      // Join any finish transaction that checked for a lease before this stream acquired it.
      return this.deps.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM threads WHERE id = ${lockThreadId} FOR SHARE`;
        return read(tx);
      }, THREAD_LOCK_TRANSACTION_OPTIONS);
    });
    return call?.userHangupPending ? { ...call, endReason: "ended_by_user" } : call;
  }

  /**
   * Bridges audio both ways and runs the call agent's tools while the lease holds. Returns true
   * when the provider has redirected the call to another process.
   */
  private async carry(
    socket: WebSocket,
    start: Extract<PhoneMediaEvent, { type: "start" }>,
    initial: LoadedCall,
    input: MediaInput,
    lease: HeldLease,
  ): Promise<boolean> {
    const { streamId } = start;
    // A terminal callback during placement or answer must wait for the opening audio.
    if (!initial.externalId) await this.deps.service.started(initial.id, start.callExternalId);
    if (initial.status === "dialing") await this.deps.service.answered(initial, new Date(), 0);
    const { listen, stopped } = input;
    const signal = AbortSignal.any([lease.signal, input.ended]);
    const call = await this.load(initial.id, initial.threadId);
    const externalId = call?.externalId;
    if (!call || !externalId || call.streamTokenHash !== initial.streamTokenHash) {
      socket.close(1000, "ended");
      return false;
    }
    if (TAKEN_OVER.includes(call.status)) {
      // A recovery already running on an older worker can displace the person on the line.
      const resumed = await transitionPhoneCall(this.deps.service.deps, call, {
        from: { status: { in: TAKEN_OVER }, streamTokenHash: call.streamTokenHash },
        data: { status: "connected", handoverUntil: null },
        card: () => ({ takeover: undefined }),
        alongside: async (tx, shown) => {
          await assertLeaseHeld(tx, lease);
          call.status = shown?.status === "on_hold" ? "on_hold" : "connected";
          if (call.status === "on_hold")
            await tx.phoneCall.update({ where: { id: call.id }, data: { status: call.status } });
        },
      });
      if (!resumed) {
        socket.close(1000, "ended");
        return false;
      }
    } else if (call.handoverUntil) {
      await runAsSystem("accept replacement media under its lease", () =>
        this.deps.prisma.phoneCall.updateMany({
          where: { id: call.id, streamTokenHash: call.streamTokenHash },
          data: { handoverUntil: null },
        }),
      );
    }
    let finishingMedia = false;
    const finishMedia = async (row: LoadedCall) => {
      // Stop agent output immediately but keep accepting the remote party's last frames.
      finishingMedia = true;
      if (row.status === "ended" && row.wakePending && row.endReason !== "ended_by_user")
        await abortableDelay(PHONE_MEDIA_TAIL_MS, AbortSignal.any([stopped, signal]));
      input.stopMedia();
    };
    if (call.status === "ended" || call.endReason) {
      await finishMedia(call);
      if ((call.status === "ended" && !call.wakePending) || signal.aborted) return false;
    }
    const { service } = this.deps;
    const redirect = async () => {
      if (finishingMedia || stopped.aborted || lease.signal.aborted) return false;
      const moved = await bestEffort(
        "hand over a phone call",
        service.redirect(call.id, externalId, { stopped, lease }),
      );
      input.handoverFailed = !moved;
      return moved === true;
    };
    // A closed upgrade has no frames to replay. An open stream can still carry opening speech.
    if (this.draining && !stopped.aborted && input.ended.aborted) return redirect();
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
    let holdWriteFailed = false;
    const lifecycle: { phase: "live" | "requesting" | "ending" | "handover" | "stopped" } = {
      phase: "live",
    };
    let deliveredUserLines = earlier.filter((line) => line.speaker === "user").length;
    const done = new AbortController();
    const stop = () => {
      if (done.signal.aborted) return;
      lifecycle.phase = "stopped";
      done.abort();
    };
    const handOver = () => {
      if (finishingMedia) return;
      // Wait for durable intent. A rollback during drain still needs a redirect.
      if (lifecycle.phase === "requesting") return;
      // Drain interrupts a goodbye, but only a live call can move to another process.
      if (lifecycle.phase !== "live") return stop();
      lifecycle.phase = "handover";
      done.abort();
    };
    if (signal.aborted) return false;
    signal.addEventListener("abort", stop, { once: true });

    // Each append rewrites the sealed transcript. Share one append for lines arriving
    // in the same turn or while the previous append is in flight, without a timer.
    const pendingLines: PhoneCallLine[] = [];
    let writing = Promise.resolve();
    const record = (line: PhoneCallLine) => {
      pendingLines.push(line);
      if (pendingLines.length === 1) {
        writing = writing.then(async () => {
          const batch = pendingLines.splice(0);
          const batchId = randomUUID();
          await bestEffort(
            "record call transcript",
            retry(() => service.addLines(call, batch, lease, batchId), {
              attempts: 3,
              delayMs: 100,
              retryable: (error) => !(error instanceof LeaseLostError),
              signal: lease.signal,
            }),
          );
        });
      }
      return writing;
    };
    const send = (message: string) => {
      if (socket.readyState === socket.OPEN) socket.send(message);
    };

    // Mute immediately. A queued resume may only unmute after commit, and never over a later hold.
    let pendingHolds = 0;
    const muted = () => onHold || pendingHolds > 0;
    let statusWrite = Promise.resolve();

    const toolCalls: Promise<unknown>[] = [];
    let session: RealtimeVoiceSession | undefined;
    let heardAudio = false;
    let closing: Promise<unknown> | undefined;
    const closeSession = () => {
      if (!session) return;
      const voice = session;
      const close = async () => {
        if (heardAudio && !lease.signal.aborted)
          await bestEffort("finish caller audio", voice.finishInput?.());
        await bestEffort("close the call agent", voice.close());
      };
      closing ??= close();
      return closing;
    };
    // The provider clock advances only for accepted audio.
    let forwardedBytes = 0;
    const gaps: { offset: number; bytes: number }[] = [];
    const skip = (bytes: number) => {
      const last = gaps.at(-1);
      if (last?.offset === forwardedBytes) last.bytes += bytes;
      else gaps.push({ offset: forwardedBytes, bytes });
    };
    const elapsedMs = (ms: number) => {
      let missing = 0;
      for (const gap of gaps) {
        if (gap.offset > ms * BYTES_PER_MS) break;
        missing += gap.bytes;
      }
      return ms + Math.round(missing / BYTES_PER_MS);
    };
    const speechStarts = new Map<string | undefined, number>();
    const sentAudio = new Set<string | undefined>();
    const droppedAudio = new Set<string | undefined>();
    const awaitingPlayback = new Map<string, PhoneCallLine>();
    const interruptReplies = () => {
      // Clearing the queue also echoes its marks. Discard them before sending clear.
      for (const line of awaitingPlayback.values())
        void record({ speaker: "note", text: CALL_AGENT_INTERRUPTED_NOTE, atMs: line.atMs });
      awaitingPlayback.clear();
      // The transport cannot tell us how much queued audio the caller heard.
      for (const item of sentAudio) {
        droppedAudio.add(item);
        void record({ speaker: "note", text: CALL_AGENT_INTERRUPTED_NOTE, atMs: atMs() });
      }
      sentAudio.clear();
    };
    const clearPlayback = () => {
      interruptReplies();
      send(codec.clear(streamId));
    };
    const onEvent = (event: RealtimeVoiceEvent) => {
      if (finishingMedia || done.signal.aborted || stopped.aborted) {
        // A final transcript can describe audio already sent, or a new reply generated by finishInput.
        if (event.type === "audio") droppedAudio.add(event.itemId);
        if (event.type !== "transcript" && event.type !== "speech_started") return;
      }
      switch (event.type) {
        case "audio":
          if (
            !muted() &&
            (event.itemId === undefined || !droppedAudio.has(event.itemId)) &&
            socket.readyState === socket.OPEN
          ) {
            send(codec.audio(streamId, event.payload));
            sentAudio.add(event.itemId);
          } else droppedAudio.add(event.itemId);
          return;
        case "speech_started":
          if (
            input.firstAudioAt !== undefined &&
            event.audioStartMs !== undefined &&
            Number.isSafeInteger(event.audioStartMs) &&
            event.audioStartMs >= 0
          )
            speechStarts.set(
              event.itemId,
              Math.max(0, input.firstAudioAt - startedAt + elapsedMs(event.audioStartMs)),
            );
          if (!muted() && !finishingMedia && !done.signal.aborted && !stopped.aborted)
            clearPlayback();
          return;
        case "transcript": {
          const now = atMs();
          let at = now;
          if (event.speaker === "party") {
            at = Math.min(now, speechStarts.get(event.itemId) ?? now);
            speechStarts.delete(event.itemId);
          } else {
            const played = sentAudio.delete(event.itemId);
            if (droppedAudio.delete(event.itemId)) {
              // A final transcript can include words never sent. The provider gives no word offsets.
              if (played)
                void record({ speaker: "note", text: CALL_AGENT_INTERRUPTED_NOTE, atMs: now });
              return;
            }
            if (!played) return;
            if (!muted()) {
              const id = randomUUID();
              awaitingPlayback.set(id, { speaker: "agent", text: event.text, atMs: at });
              if (!stopped.aborted && socket.readyState === socket.OPEN)
                send(codec.mark(streamId, id));
              return;
            }
          }
          if (!muted()) void record({ speaker: event.speaker, text: event.text, atMs: at });
          return;
        }
        case "tool_call":
          if (lifecycle.phase !== "live") {
            session?.toolResult(event.callId, CALL_AGENT_TOOL_REPLIES.hangupPending, false);
            return;
          }
          toolCalls.push(
            handleTool(event.callId, event.name, event.arguments).catch((error: unknown) =>
              getLogger().error("phone_call.tool_failed", { callId: call.id, error }),
            ),
          );
          return;
        case "closed":
          if (event.error)
            getLogger().warn("phone_call.session_closed", { callId: call.id, error: event.error });
          // Nobody would speak on the line, and closing the stream may not end the call.
          if (lifecycle.phase === "live")
            toolCalls.push(bestEffort("end a call that lost its voice", endCall()));
          stop();
          return;
      }
    };

    const endCall = async () => {
      if (await service.requestHangup(call.id, { lease }))
        await service.completeHangup(call.id, externalId, "completed");
    };

    // A takeover refuses changes while the call goes on, so the agent stays and tries again.
    const stopUnlessLive = async () => {
      const row = await this.load(call.id);
      if (row && row.status !== "ended" && !row.endReason)
        throw new Error("The call is being taken over");
      stop();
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
          await record({ speaker: "note", text: "Used the keypad", atMs: atMs() });
          reply(CALL_AGENT_TOOL_REPLIES.pressed, false);
          return;
        }
        case "wait_on_hold":
        case "person_answered": {
          const hold = name === "wait_on_hold";
          if (hold) {
            pendingHolds++;
            clearPlayback();
          }
          const change = statusWrite.then(async () => {
            try {
              if (!(await service.setStatus(call, hold ? "on_hold" : "connected", lease))) {
                // Our own hangup intent rejects queued changes while the goodbye plays.
                if (lifecycle.phase === "live") await stopUnlessLive();
                return;
              }
              onHold = hold;
              holdWriteFailed = false;
            } catch (error) {
              onHold = true;
              holdWriteFailed = true;
              if (!done.signal.aborted) reply(CALL_AGENT_TOOL_REPLIES.statusFailed, true);
              getLogger().error("phone_call.status_failed", { callId: call.id, error });
              return;
            } finally {
              if (hold) pendingHolds--;
            }
            if (!done.signal.aborted)
              reply(
                hold ? CALL_AGENT_TOOL_REPLIES.onHold : CALL_AGENT_TOOL_REPLIES.personAnswered,
                !muted(),
              );
          });
          statusWrite = bestEffort("reply to a call status change", change);
          return statusWrite;
        }
        case "ask_user": {
          const question = typeof args.question === "string" ? args.question : "";
          await bestEffort(
            "ask the user during a call",
            service.setQuestion(call, question || undefined),
          );
          reply(CALL_AGENT_TOOL_REPLIES.asked, true);
          return;
        }
        case "end_call": {
          const outcome = typeof args.outcome === "string" ? args.outcome : undefined;
          lifecycle.phase = "requesting";
          try {
            if (!(await service.requestHangup(call.id, { outcome, lease })))
              return await stopUnlessLive();
          } catch (error) {
            if (!done.signal.aborted) {
              lifecycle.phase = "live";
              if (this.draining) handOver();
              else reply(CALL_AGENT_TOOL_REPLIES.hangupFailed, true);
            }
            throw error;
          }
          if (!done.signal.aborted) {
            lifecycle.phase = "ending";
            if (this.draining) stop();
            else reply(CALL_AGENT_TOOL_REPLIES.hangingUp, false);
          }
          await abortableDelay(GOODBYE_MS, done.signal);
          stop();
          const [finished] = await Promise.allSettled([
            service.completeHangup(call.id, externalId, "completed"),
            closeSession(),
          ]);
          if (finished.status === "rejected") throw finished.reason;
          return;
        }
        default:
          reply(CALL_AGENT_TOOL_REPLIES.unknown(name), false);
      }
    };

    // Cancel setup immediately, but let an open session finish transcribing on media stop.
    const opening = new AbortController();
    const cancelOpen = () => opening.abort();
    done.signal.addEventListener("abort", cancelOpen, { once: true });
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
          signal: AbortSignal.any([opening.signal, lease.signal]),
        },
      );
    } catch (error) {
      await writing;
      // The line dropped or the call moved while the agent connected: nothing failed here.
      if (done.signal.aborted || stopped.aborted) return false;
      if (this.draining && (await redirect())) return true;
      // Nobody would speak on the line: end the call rather than leave it silent.
      getLogger().warn("phone_call.voice_unavailable", { callId: call.id, error });
      const requested = await service.requestHangup(call.id, {
        lease,
        reason: "failed",
        outcome: "The call could not start because the voice connection was unavailable.",
      });
      if (requested) await service.completeHangup(call.id, externalId, "failed");
      if (socket.readyState === socket.OPEN) socket.close(1000, "done");
      return false;
    } finally {
      done.signal.removeEventListener("abort", cancelOpen);
    }

    // Lines the user sent since the agent last read them.
    const readUserLines = async () => {
      const fresh = await this.load(call.id);
      if (!fresh || fresh.status === "ended" || fresh.endReason === "ended_by_user") {
        // Gone with its Space, or settled elsewhere: nobody should stay on the line.
        if (!fresh) stop();
        else await finishMedia(fresh);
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
    let redirected = false;
    let unsubscribe: (() => Promise<void>) | undefined;
    let sweep: ReturnType<typeof setInterval> | undefined;
    let warning: ReturnType<typeof setTimeout> | undefined;
    try {
      // Guidance sent while ringing must precede any audio that can trigger a reply.
      if (!stopped.aborted) {
        unsubscribe = await this.deps.realtime?.subscribe(phoneCallTopic(call.id), () => {
          void deliverUserLines();
        });
        await deliverUserLines();
      }
      listen((event, replay) => {
        if (event.type === "playback") {
          const line = awaitingPlayback.get(event.id);
          if (line) void record(line);
          awaitingPlayback.delete(event.id);
          return;
        }
        if (signal.aborted || (done.signal.aborted && lifecycle.phase !== "handover")) return;
        if (event.type === "audio") {
          const bytes = Buffer.byteLength(event.payload, "base64");
          if (session?.appendAudio(event.payload, replay)) {
            heardAudio = true;
            forwardedBytes += bytes;
          } else skip(bytes);
        }
      });
      if (input.overflowBytes) skip(input.overflowBytes);
      if (done.signal.aborted) {
        if (this.draining && input.ended.aborted) redirected = await redirect();
        return redirected;
      }
      // A missed signal must not lose the user's reply for the rest of the call.
      sweep = setInterval(() => void deliverUserLines(), PHONE_CALL_LEASE_MS / 2);

      const warnAt = call.maxSeconds * 1000 - 60_000 - atMs();
      warning =
        warnAt > 0
          ? setTimeout(() => session?.instruct(CALL_AGENT_TIME_WARNING), warnAt)
          : undefined;

      this.live.set(call.id, handOver);
      // A drain that began while this call was being set up did not see it.
      if (this.draining) handOver();
      if (!done.signal.aborted) {
        await new Promise<void>((resolve) =>
          done.signal.addEventListener("abort", () => resolve(), { once: true }),
        );
      }
    } finally {
      if (warning) clearTimeout(warning);
      if (sweep) clearInterval(sweep);
      this.live.delete(call.id);
      await bestEffort("stop listening for call messages", unsubscribe?.());
      await Promise.allSettled(toolCalls);
      // Keep receiving speech until the provider switches streams. The new bridge buffers
      // its opening audio while this lease protects the final transcript writes.
      let canRedirect = lifecycle.phase === "handover";
      // A replacement may also take over after an unexpected disconnect.
      if (holdWriteFailed && !lease.signal.aborted) {
        const saved = await bestEffort(
          "restore a phone hold",
          service.setStatus(call, "on_hold", lease),
        );
        if (saved === undefined && !lease.signal.aborted) {
          let terminate = false;
          try {
            terminate = !!(await service.requestHangup(call.id, { lease, reason: "failed" }));
          } catch (error) {
            // A storage outage must not let recovery reopen a locally muted call.
            terminate = !(error instanceof LeaseLostError) && !lease.signal.aborted;
            getLogger().error("phone_call.hold_hangup_failed", { callId: call.id, error });
          }
          if (terminate)
            await bestEffort(
              "end a call with an unsaved hold",
              service.completeHangup(call.id, externalId, "failed"),
            );
        }
        canRedirect &&= !!saved;
      }
      if (canRedirect) {
        redirected = await redirect();
        if (redirected) await abortableDelay(PHONE_MEDIA_TAIL_MS, signal);
      }
      listen(undefined);
      await closeSession();
      interruptReplies();
      // Closing can deliver final lines. Keep the lease until the next owner can read them.
      await writing;
      if (!redirected && socket.readyState === socket.OPEN) socket.close(1000, "done");
    }
    return redirected;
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
