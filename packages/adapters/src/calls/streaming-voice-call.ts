import type { StreamingVoiceSession } from "@rakazo/adapter-kit";
import type { LiveThreadSnapshot, ThreadSnapshotEvent } from "@rakazo/core";
import {
  createCallReplySpeech,
  progressMessageId,
  reduceThreadSnapshot,
  speechFromBlocks,
  toUtterances,
} from "@rakazo/core";
import type { ThreadEvents } from "@rakazo/db";
import { LIVE_VOICE_TOOL_REPLIES } from "./live-voice.prompt.js";
import type { QueuedVoiceRunOutcome } from "./streaming-voice-run.js";

interface SentTurn {
  runId: string;
  messageId: string;
  taskId: string | null;
  cursor: number;
}

interface CallHost {
  threadId: string;
  events: Pick<ThreadEvents, "follow">;
  send(words: string): Promise<SentTurn | null>;
  followQueued(
    sent: SentTurn,
    signal: AbortSignal,
    pastNeedsUser: boolean,
  ): Promise<QueuedVoiceRunOutcome>;
  thinking(): void;
  allowed(): Promise<boolean>;
  transcript(text: string, opening: boolean): void;
  failed(): void;
  writeAudio(payload: string): Promise<void>;
}

/** Read the same public reply as a turn-based call, from the cursor preceding this turn. */
async function* replyText(
  events: AsyncIterable<ThreadSnapshotEvent>,
  threadId: string,
  runId: string,
): AsyncGenerator<string> {
  const speech = createCallReplySpeech();
  let snapshot: LiveThreadSnapshot = {
    threadId,
    olderCursor: null,
    messages: [],
    run: { id: runId, status: "running" },
  };
  for await (const event of events) {
    if (event.type === "thread.cleared") return;
    if (event.runId !== runId) continue;
    switch (event.type) {
      case "thread.progress":
        if (event.payload?.shown !== true && !event.payload?.reset) continue;
        break;
      case "thread.message.created":
      case "agent.tool.called":
        break;
      case "run.waiting_input":
      case "computer.takeover.requested":
        yield LIVE_VOICE_TOOL_REPLIES.needsApproval;
        continue;
      // The clients speak the farewell from the call marker. Subsequent work stays in chat.
      case "thread.call.ended":
        return;
      case "run.failed":
      case "run.cancelled":
        yield LIVE_VOICE_TOOL_REPLIES.actionFailed;
        return;
      case "run.completed": {
        const message = snapshot.messages.findLast(
          (m) => m.role === "bot" && m.id !== progressMessageId({ runId }),
        );
        if (message) yield speech.finish(runId, speechFromBlocks(message.blocks), message.id);
        return;
      }
      default:
        continue;
    }
    snapshot = reduceThreadSnapshot(snapshot, event) ?? snapshot;
    const text = speech.take(snapshot.messages, runId);
    if (text) yield text;
  }
}

/** An interruption stops playback and the event subscription, never the bot's work in chat. */
export class StreamingVoiceCall {
  private current?: AbortController;
  private pending?: Promise<SentTurn | null>;

  constructor(
    readonly session: StreamingVoiceSession,
    private readonly host: CallHost,
  ) {}

  interrupt() {
    this.current?.abort();
  }

  /** Send every final immediately. Only the last real turn gets the floor when speech stops. */
  heard(words: string) {
    this.pending = this.host.send(words).catch(() => {
      this.host.failed();
      return null;
    });
  }

  greet(opening: string) {
    return this.play({ opening });
  }

  async speakLatest() {
    const pending = this.pending;
    if (!pending) return;
    this.pending = undefined;
    this.host.thinking();
    await this.play({ pending });
  }

  private async play(source: { opening: string } | { pending: Promise<SentTurn | null> }) {
    this.interrupt();
    this.current = new AbortController();
    const { signal } = this.current;
    const { host } = this;
    const say = async (text: string) => {
      for (const utterance of toUtterances(text)) {
        if (signal.aborted || !(await host.allowed())) return;
        signal.throwIfAborted();
        host.transcript(utterance, "opening" in source);
        await this.session.speak(utterance, signal, host.writeAudio);
      }
    };
    try {
      if ("opening" in source) {
        await say(source.opening);
        return;
      }
      const sent = await source.pending;
      if (!sent || signal.aborted) return;
      // A busy run may be writing an earlier answer, or hand the message to a continuation.
      if (!sent.taskId) {
        let reply = await host.followQueued(sent, signal, false);
        if (reply.kind === "needs_user") {
          await say(LIVE_VOICE_TOOL_REPLIES.needsApproval);
          reply = await host.followQueued(sent, signal, true);
          if (reply.kind === "timeout") return;
        }
        if (reply.kind === "answer") await say(reply.text);
        else if (reply.kind !== "aborted") await say(LIVE_VOICE_TOOL_REPLIES.sentToChat);
        return;
      }
      // The call's duration cap still applies while the bot waits for an answer in chat.
      const events = host.events.follow(host.threadId, sent.cursor, signal);
      for await (const text of replyText(events, host.threadId, sent.runId)) {
        if (signal.aborted) break;
        await say(text);
      }
    } catch {
      if (!signal.aborted) host.failed();
    }
  }
}
