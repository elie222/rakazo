import type { RealtimeFanout } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import { BACKGROUND_HELPER_TRIGGER, HELPER_RESULT_TRIGGER, isRecord } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { runAsTenant, storedMessageBlocks } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { USER_PROGRESS_CLIENT_NONCE_PREFIX } from "../runs/lifecycle/user-progress.js";
import { callEndArgs } from "./call-request.js";
import type { LiveVoiceEnd } from "./live-voice-ending.js";
import type { LiveVoiceNews } from "./live-voice-news.js";
import { liveVoiceFailure } from "./live-voice-news.js";

/** Work that takes longer than this is announced once, so the caller is not left in silence. */
const LONG_WORK_MS = 30_000;

interface LiveVoiceWords {
  callId: string;
  text: string;
  messageId: string;
  runId: string;
  /** They were sent to a run already under way, which can answer them before it ends. */
  joined: boolean;
}

interface FollowedWords extends LiveVoiceWords {
  longTimer?: ReturnType<typeof setTimeout>;
}

interface FollowedRun {
  /** The delegation its news goes to. */
  callId: string;
  /** What the caller said that this run answers. */
  request: string[];
  late: boolean;
  askedUser: boolean;
  /** A finished child stays known until its parent settles. */
  childIds: string[];
}

function followedRun(callId: string, request: string[], late = false): FollowedRun {
  return { callId, request, late, askedUser: false, childIds: [] };
}

const RUN_SELECT = {
  id: true,
  status: true,
  error: true,
  trigger: true,
  delegatedFromRunId: true,
  botOutcomeReturnedAt: true,
} as const;
type RunRow = Prisma.RunGetPayload<{ select: typeof RUN_SELECT }>;

function messageText(message: { id: string; blocks: Prisma.JsonValue }): string {
  return storedMessageBlocks(message)
    .flatMap((block) => (block.kind === "text" && block.text.trim() ? [block.text.trim()] : []))
    .join(" ");
}

/**
 * Follows the bot's work for one call until each piece has been told: the runs that answer the
 * caller's words, the subagents those runs start, and the turns that bring their results back.
 * Words sent while the bot is busy join its run, and move to a continuation when that run ends
 * without reading them.
 */
export class LiveVoiceRuns {
  private readonly words = new Map<string, FollowedWords>();
  private readonly runs = new Map<string, FollowedRun>();
  /** Messages already told: an update can become the final reply, and a run can be read twice. */
  private readonly told = new Set<string>();
  private subscription: Promise<() => Promise<void>> | undefined;
  private checking = false;
  private changed = false;
  /** The last effect looked at of each run, so an `end_call` counts once. */
  private readonly effectSeqs = new Map<string, number>();

  constructor(
    private readonly deps: { prisma: PrismaClient; realtime: Pick<RealtimeFanout, "subscribe"> },
    private readonly actor: Actor,
    private readonly chat: { threadId: string; botId: string; voiceCallId: string },
    /** `stillTrue` says whether the news holds at the moment it is spoken. */
    private readonly tell: (callId: string, news: LiveVoiceNews, stillTrue: () => boolean) => void,
    /** The bot wants the call to end; what that run still does is for the chat. */
    private readonly end: (end: LiveVoiceEnd) => void,
    private readonly callEnded: AbortSignal,
  ) {
    callEnded.addEventListener("abort", () => this.stop(), { once: true });
  }

  /** Whether anything is still under way, subagents included. */
  get working(): boolean {
    return this.words.size > 0 || this.runs.size > 0;
  }

  /** Whether the caller waits for a first word about something they said. */
  get unanswered(): boolean {
    return [...this.words.values()].some((words) => words.longTimer !== undefined);
  }

  /** Whether more news about this delegation can come. */
  follows(callId: string): boolean {
    return this.words.has(callId) || [...this.runs.values()].some((run) => run.callId === callId);
  }

  async follow(sent: LiveVoiceWords): Promise<void> {
    if (this.callEnded.aborted) return;
    for (const earlier of this.words.values()) {
      if (earlier.runId === sent.runId) this.answered(earlier, { kind: "joined" });
    }
    const words: FollowedWords = { ...sent };
    words.longTimer = setTimeout(() => {
      this.tell(
        sent.callId,
        { kind: "long" },
        () => words.longTimer !== undefined && this.words.get(sent.callId) === words,
      );
    }, LONG_WORK_MS);
    this.words.set(sent.callId, words);
    const run = this.runs.get(sent.runId);
    if (run) {
      run.callId = sent.callId;
      run.request.push(sent.text);
    } else this.runs.set(sent.runId, followedRun(sent.callId, [sent.text]));
    try {
      this.subscription ??= this.deps.realtime.subscribe(`thread:${this.chat.threadId}`, () =>
        this.checkSoon(),
      );
      await this.subscription;
    } catch {
      this.subscription = undefined;
      if (this.words.get(sent.callId) !== words) return;
      this.runs.delete(sent.runId);
      this.answered(words, { kind: "unreachable" });
      return;
    }
    this.checkSoon();
  }

  private stop(): void {
    for (const words of this.words.values()) clearTimeout(words.longTimer);
    this.words.clear();
    this.runs.clear();
    const unsubscribe = this.subscription?.then((end) => end());
    if (unsubscribe) void bestEffort("live-voice.unsubscribe-thread", unsubscribe);
  }

  private answered(words: FollowedWords, news: LiveVoiceNews): void {
    clearTimeout(words.longTimer);
    this.words.delete(words.callId);
    this.tell(words.callId, news, () => true);
  }

  /** One check at a time; changes that arrive during it lead to one more. */
  private checkSoon(): void {
    this.changed = true;
    if (this.checking) return;
    this.checking = true;
    void (async () => {
      while (this.changed && this.working) {
        this.changed = false;
        await bestEffort(
          "live-voice.check-runs",
          runAsTenant(this.actor, () => this.check()),
        );
      }
      this.checking = false;
    })();
  }

  private async check(): Promise<void> {
    const { prisma } = this.deps;
    const rows = await prisma.run.findMany({
      where: { id: { in: [...this.runs.keys()] } },
      // The news about a subagent comes after that of the run that started it.
      orderBy: { createdAt: "asc" },
      select: RUN_SELECT,
    });
    // Read after the runs, so a run seen as ended has already passed on what it did not read,
    // has started every subagent and result turn it ever will, and has asked to end the call if it
    // does.
    await this.takeEnd(rows);
    await this.followMovedWords();
    const started = await prisma.run.findMany({
      where: {
        delegatedFromRunId: { in: rows.map((row) => row.id) },
        trigger: { in: [BACKGROUND_HELPER_TRIGGER, HELPER_RESULT_TRIGGER] },
        id: { notIn: [...this.runs.values()].flatMap((run) => run.childIds) },
      },
      select: RUN_SELECT,
    });
    for (const row of rows) {
      const run = this.runs.get(row.id);
      if (run) await this.settle(row, run, started);
    }
  }

  private async takeEnd(rows: RunRow[]): Promise<void> {
    const { threadId, voiceCallId } = this.chat;
    const effects = await this.deps.prisma.event.findMany({
      where: {
        threadId,
        type: "effect.recorded",
        OR: rows.map(({ id }) => ({ runId: id, seq: { gt: this.effectSeqs.get(id) ?? 0 } })),
      },
      orderBy: { seq: "asc" },
      select: { seq: true, runId: true, payload: true },
    });
    // Payloads are encrypted, so a query cannot match the call.
    const event = effects.findLast(
      ({ payload }) =>
        isRecord(payload) && payload.tool === "end_call" && payload.callId === voiceCallId,
    );
    const unread = event && (await this.unreadAt(event.seq));
    // Only now, so that a failed read is tried again.
    for (const { runId, seq } of effects) if (runId) this.effectSeqs.set(runId, seq);
    if (!event || unread) return;
    const row = rows.find(({ id }) => id === event.runId);
    const run = row && this.runs.get(row.id);
    if (!run || this.callEnded.aborted) return;
    this.runs.delete(row.id);
    this.settleWords(row.id);
    this.end({ ...callEndArgs(event.payload), callId: run.callId, run: row });
  }

  /**
   * Whether the bot had yet to read something the caller said when it recorded the event `seq`.
   * Words that started a run are read from its start and are never claimed. Words that arrive
   * during the check are newer than the event.
   */
  private async unreadAt(seq: number): Promise<boolean> {
    const known = new Set(this.words.values());
    const joined = [...known].filter((words) => words.joined);
    if (!joined.length) return false;
    const { prisma } = this.deps;
    const [messages, claims] = await Promise.all([
      prisma.message.findMany({
        where: { id: { in: joined.map((words) => words.messageId) } },
        select: { id: true, seq: true },
      }),
      prisma.event.findMany({
        where: {
          threadId: this.chat.threadId,
          runId: { in: joined.map((words) => words.runId) },
          type: "run.steering.claimed",
          seq: { lt: seq },
        },
        select: { runId: true, payload: true },
      }),
    ]);
    if ([...this.words.values()].some((words) => !known.has(words))) return true;
    // A claim takes every message below its watermark, which unlike its time cannot drift.
    return joined.some((words) => {
      const message = messages.find(({ id }) => id === words.messageId);
      return (
        message &&
        !claims.some(
          ({ runId, payload }) =>
            runId === words.runId &&
            isRecord(payload) &&
            Number(payload.nextMessageSeq) > message.seq,
        )
      );
    });
  }

  private async followMovedWords(): Promise<void> {
    const waiting = [...this.words.values()];
    if (!waiting.length) return;
    const joined = await this.deps.prisma.steeringMessage.findMany({
      where: { botId: this.chat.botId, messageId: { in: waiting.map((words) => words.messageId) } },
      select: { messageId: true, runId: true },
    });
    for (const words of waiting) {
      const runId = joined.find((row) => row.messageId === words.messageId)?.runId;
      if (!runId || runId === words.runId) continue;
      const left = this.runs.get(words.runId);
      if (left) left.request = left.request.filter((text) => text !== words.text);
      words.runId = runId;
      words.joined = false;
      this.runs.set(runId, followedRun(words.callId, [words.text]));
      this.changed = true;
    }
  }

  private async settle(row: RunRow, run: FollowedRun, started: RunRow[]): Promise<void> {
    const waiting = row.status === "waiting_input" || row.status === "waiting_takeover";
    const asksAgain = waiting && !run.askedUser;
    run.askedUser = waiting;
    if (asksAgain) this.news(row.id, run, { kind: "needs_user" });
    const ended = ["completed", "failed", "cancelled"].includes(row.status);
    const helper = row.trigger === BACKGROUND_HELPER_TRIGGER;
    for (const child of started) {
      if (child.delegatedFromRunId !== row.id) continue;
      this.runs.set(child.id, followedRun(run.callId, run.request, true));
      run.childIds.push(child.id);
      this.changed = true;
    }
    if (helper) {
      // Its card is settled once its result turn exists; one that was stopped gets none.
      if (ended && row.botOutcomeReturnedAt) this.runs.delete(row.id);
      return;
    }
    if (!ended) {
      await this.tellAsides(row.id, run);
      return;
    }
    this.runs.delete(row.id);
    if (row.status !== "completed") {
      this.news(row.id, run, liveVoiceFailure(row.status === "failed" ? row.error : null));
      return;
    }
    const reply = await this.deps.prisma.message.findFirst({
      where: { threadId: this.chat.threadId, role: "bot", runId: row.id },
      orderBy: { createdAt: "desc" },
      select: { id: true, blocks: true },
    });
    if (reply && this.told.has(reply.id)) return this.settleWords(row.id);
    if (reply) this.told.add(reply.id);
    const text = reply ? messageText(reply) : "";
    if (run.childIds.length) this.news(row.id, run, { kind: "started", text });
    // A result turn may leave its result for a later one; it has nothing to say then.
    else if (text || !run.late) {
      const request = run.request.join(" ");
      this.news(row.id, run, { kind: "answer", text, late: run.late, request });
    }
  }

  /** What the bot wrote to the caller's newest words while it went on with its work. */
  private async tellAsides(runId: string, run: FollowedRun): Promise<void> {
    const words = this.words.get(run.callId);
    if (!words?.joined || words.runId !== runId) return;
    const read = await this.deps.prisma.steeringMessage.findUnique({
      where: { messageId_botId: { messageId: words.messageId, botId: this.chat.botId } },
      select: { claimedAt: true },
    });
    if (!read?.claimedAt) return;
    const replies = await this.deps.prisma.message.findMany({
      where: {
        threadId: this.chat.threadId,
        role: "bot",
        runId,
        createdAt: { gt: read.claimedAt },
        clientNonce: { startsWith: USER_PROGRESS_CLIENT_NONCE_PREFIX },
      },
      orderBy: { seq: "asc" },
      select: { id: true, blocks: true },
    });
    for (const reply of replies) {
      const text = messageText(reply);
      this.told.add(reply.id);
      if (text) this.news(runId, run, { kind: "aside", text });
    }
  }

  private news(runId: string, run: FollowedRun, news: LiveVoiceNews): void {
    if (this.callEnded.aborted) return;
    this.settleWords(runId, news.kind === "needs_user");
    const askedNow = () => run.askedUser && this.runs.get(runId) === run;
    this.tell(run.callId, news, news.kind === "needs_user" ? askedNow : () => true);
  }

  /** An approval pause stops reminders, but unread words can still move to a continuation. */
  private settleWords(runId: string, paused = false): void {
    for (const words of this.words.values()) {
      if (words.runId !== runId) continue;
      clearTimeout(words.longTimer);
      if (paused) delete words.longTimer;
      else this.words.delete(words.callId);
    }
  }
}
