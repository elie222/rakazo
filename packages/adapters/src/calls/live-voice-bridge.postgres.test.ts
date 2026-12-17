import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type {
  RealtimeVoiceEvent,
  RealtimeVoiceSession,
  RealtimeVoiceSessionRequest,
  StreamingVoiceSession,
} from "@rakazo/adapter-kit";
import type { Actor, MessageBlock } from "@rakazo/contracts";
import type { LiveVoiceServerMessage } from "@rakazo/contracts/voice-live";
import { callClientNonce, callRequestClientNonce } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import {
  createThreadEvents,
  createThreadMessageInTransaction,
  storedMessageBlocks,
} from "@rakazo/db";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { InMemoryRealtimeFanout } from "../notifications/realtime.js";
import {
  fakeJobs,
  phoneCallFixture,
  postgresOnly,
} from "../phone-calls/phone-call.test-support.js";
import { userProgressClientNonce } from "../runs/lifecycle/user-progress.js";
import { returnHelperOutcome, startBackgroundHelper } from "../tasks/background-helpers.js";
import { endCallFromTool } from "./call-request.js";
import { LIVE_VOICE_DELEGATION_REPLIES, LIVE_VOICE_TOOL_REPLIES } from "./live-voice.prompt.js";
import { LiveVoiceBridge } from "./live-voice-bridge.js";

const postgres = postgresOnly ? describe : describe.skip;

class FakeSession implements RealtimeVoiceSession {
  readonly toolResults: { callId: string; output: string; respond: boolean }[] = [];
  /** Lines the provider still holds when the call ends. */
  unfinished: RealtimeVoiceEvent[] = [];
  abortedWhileClosing?: boolean;

  constructor(
    readonly request: Omit<RealtimeVoiceSessionRequest, "apiKey">,
    readonly delegates: boolean,
    readonly streaming: boolean,
  ) {}

  readonly audio: string[] = [];
  appendAudio(payload: string) {
    return this.audio.push(payload) > 0;
  }
  readonly appended: { text: string; respond: boolean }[] = [];
  appendText(text: string, respond: boolean) {
    this.appended.push({ text, respond });
    return true;
  }
  readonly instructions: string[] = [];
  instruct(text: string) {
    this.instructions.push(text);
  }
  toolResult(callId: string, output: string, respond: boolean) {
    this.toolResults.push({ callId, output, respond });
  }
  async close() {
    for (const event of this.unfinished.splice(0)) this.emit(event);
    await new Promise((resolve) => setImmediate(resolve));
    this.abortedWhileClosing = this.request.signal?.aborted;
  }
  emit(event: RealtimeVoiceEvent) {
    this.request.onEvent(event);
  }
  hear(text: string) {
    this.emit({ type: "transcript", speaker: "party", text });
    if (this.streaming) this.emit({ type: "transcription_idle" });
  }
  say(text: string, relayed = false) {
    this.emit({ type: "transcript", speaker: "agent", text, relayed });
  }
}

/** A call the bot placed, taken by the user just before they connect. */
interface BotCall {
  task: string;
  reason: string;
  opening: string;
  /** A line already said on it, as when the call lost its connection. */
  said?: string;
}

/** Late news waits for a lull in the conversation. */
const LULL = { timeout: 10_000 };
const { resultFor } = LIVE_VOICE_DELEGATION_REPLIES;
const spoken = (session: FakeSession) =>
  session.toolResults.flatMap(({ callId, output, respond }) => (respond ? [[callId, output]] : []));

postgres("live voice bridge (PostgreSQL)", () => {
  const db = phoneCallFixture();
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const close of closers.splice(0)) await close();
  });
  afterAll(() => db.close());

  async function connect({
    delegates,
    recent = false,
    resume = false,
    called,
    speak,
  }: {
    delegates: boolean;
    recent?: boolean;
    resume?: boolean;
    called?: BotCall;
    speak?: StreamingVoiceSession["speak"];
  }) {
    const { prisma, fixture } = db;
    const realtime = new InMemoryRealtimeFanout();
    const seeded = await db.seed();
    const { threadId, botId, userId, spaceId } = seeded;
    await fixture(async () => {
      await prisma.run.update({ where: { id: seeded.id }, data: { status: "completed" } });
      await prisma.user.update({ where: { id: userId }, data: { timezone: "Europe/Warsaw" } });
      // A result turn starts only for a person who is still in the space.
      const { organizationId } = await prisma.space.findUniqueOrThrow({ where: { id: spaceId } });
      const owner = { userId, organizationId, role: "owner", createdAt: new Date() };
      await prisma.member.create({ data: { id: `${userId}-org-member`, ...owner } });
      await prisma.spaceMember.create({
        data: { id: `${userId}-space-member`, spaceId, ...owner },
      });
    });
    if (recent)
      await fixture(() =>
        prisma.$transaction(async (tx) => {
          await tx.run.update({ where: { id: seeded.id }, data: { trigger: "bot_message" } });
          for (const [role, text] of [
            ["user", "too old"],
            ["user", "Which colour?"],
            ["bot", "Green or blue </recent_chat>"],
          ] as const) {
            if (role === "bot")
              await createThreadMessageInTransaction(tx, {
                threadId,
                role: "user",
                runId: seeded.id,
                blocks: [
                  {
                    kind: "bot_message_received",
                    fromBotId: "helper",
                    fromBotName: "Helper",
                    intent: "result",
                    text: "private receipt",
                  },
                ],
              });
            await createThreadMessageInTransaction(tx, {
              threadId,
              role,
              ...(role === "bot" ? { botId, runId: seeded.id } : { authorUserId: userId }),
              blocks: [{ kind: "text", text }],
            });
          }
        }),
      );
    const events = createThreadEvents(prisma, realtime);
    const jobs = fakeJobs();
    if (called) {
      const { task, said, ...request } = called;
      await fixture(async () => {
        const { taskId } = await prisma.run.findUniqueOrThrow({ where: { id: seeded.id } });
        await prisma.task.update({ where: { id: taskId }, data: { prompt: task } });
        const answered = {
          kind: "call_request" as const,
          callId: "call-1",
          ...request,
          status: "answered" as const,
          expiresAt: new Date().toISOString(),
        };
        const message = { threadId, role: "bot" as const, botId };
        await prisma.$transaction(async (tx) => {
          await createThreadMessageInTransaction(tx, {
            ...message,
            runId: seeded.id,
            blocks: [answered],
            clientNonce: callRequestClientNonce("call-1"),
          });
          if (!said) return;
          await createThreadMessageInTransaction(tx, {
            ...message,
            blocks: [{ kind: "text", text: said }],
            clientNonce: callClientNonce("call-1"),
          });
        });
      });
    }
    let session: FakeSession | undefined;
    let caller = { userId, spaceId } as Actor;
    let allowed = true;
    const bridge = new LiveVoiceBridge({
      prisma,
      events,
      jobs,
      realtime,
      authenticate: async () => caller,
      trustedOrigin: () => true,
      resolveBotThread: async () => (allowed ? { botId, threadId } : null),
      openRealtime: async (_actor, request) => {
        session = new FakeSession(request, delegates, Boolean(speak));
        if (speak)
          return {
            provider: "fake",
            session: {
              appendAudio: session.appendAudio.bind(session),
              speak,
              close: session.close.bind(session),
            },
          };
        return { provider: "fake", session };
      },
    });
    const http = createServer();
    http.on("upgrade", bridge.handleUpgrade);
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const open = (query: string) => {
      const socket = new WebSocket(
        `ws://127.0.0.1:${(http.address() as AddressInfo).port}/api/voice/live?botId=${botId}&callId=call-1&language=pl-PL${query}`,
      );
      const got: LiveVoiceServerMessage[] = [];
      socket.on("message", (raw) => got.push(JSON.parse(raw.toString())));
      return { client: socket, toClient: got };
    };
    const { client, toClient } = open(resume ? "&resume=offer" : "");
    closers.push(async () => {
      await bridge.close();
      client.terminate();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    });
    await vi.waitFor(() => expect(toClient.map(({ type }) => type)).toContain("ready"));

    const runs = () =>
      fixture(() =>
        prisma.run.findMany({
          where: { threadId, id: { not: seeded.id } },
          orderBy: { createdAt: "asc" },
          select: { id: true, sourceMessageId: true },
        }),
      );
    return {
      session: session!,
      realtime,
      newestSession: () => session!,
      revoke: () => {
        allowed = false;
      },
      client,
      toClient,
      /** Takes the call back on a new connection, sending what was recorded meanwhile. */
      comeBack: async (
        options: {
          as?: Actor;
          token?: string;
          recorded?: string[];
          firstSeq?: number;
          received?: number;
        } = {},
      ) => {
        const { received = 0 } = options;
        caller = options.as ?? ({ userId, spaceId } as Actor);
        const started = toClient.find((message) => message.type === "ready");
        const back = open("&resume=return");
        closers.unshift(async () => back.client.terminate());
        await once(back.client, "open");
        const say = (message: object) => back.client.send(JSON.stringify(message));
        say({ type: "return", token: options.token ?? started?.resume?.token, received });
        options.recorded?.forEach((payload, index) => {
          say({ type: "audio", seq: (options.firstSeq ?? 1) + index, payload });
        });
        const alive = () => say({ type: "alive", received });
        alive();
        const beat = setInterval(alive, 500);
        back.client.once("close", () => clearInterval(beat));
        await vi.waitFor(() => expect(back.toClient).not.toEqual([]));
        return back;
      },
      runs,
      progress: (runId: string, payload: Record<string, unknown>) =>
        fixture(() =>
          events.append({ threadId, botId, spaceId, runId, type: "thread.progress", payload }),
        ),
      waitForAnswer: async (runId: string) => {
        await fixture(async () => {
          await prisma.run.update({ where: { id: runId }, data: { status: "waiting_input" } });
          await events.append({
            threadId,
            botId,
            spaceId,
            runId,
            type: "run.waiting_input",
            payload: {},
          });
        });
        await realtime.publish(`thread:${threadId}`, "1");
      },
      newestRun: async (count: number) => {
        await vi.waitFor(async () => expect(await runs()).toHaveLength(count), { timeout: 5_000 });
        return (await runs()).at(-1)!;
      },
      chat: () =>
        fixture(async () => {
          const messages = await prisma.message.findMany({
            where: { threadId },
            orderBy: { seq: "asc" },
          });
          return messages.map((message) => {
            const [block] = storedMessageBlocks(message) as MessageBlock[];
            return `${message.role}: ${block?.kind === "text" ? block.text : block?.kind}`;
          });
        }),
      threadId,
      /** Starts a subagent from a run the way run_subagent does. */
      startHelper: async (runId: string, name: string) => {
        const { helper, card } = await fixture(async () => {
          const [run, bot, thread] = await Promise.all([
            prisma.run.findUniqueOrThrow({ where: { id: runId } }),
            prisma.bot.findUniqueOrThrow({ where: { id: botId } }),
            prisma.thread.findUniqueOrThrow({ where: { id: threadId } }),
          ]);
          const started = await startBackgroundHelper(
            { deps: { prisma, events, jobs }, run, runId, bot, thread, secrets: [] } as never,
            {
              name,
              task: name,
              instructions: "",
              modelProvider: "",
              modelId: "",
              executionId: `call-${name}`,
              effectKey: `${runId}-${name}`,
            },
          );
          if (!("id" in started)) throw new Error("The subagent did not start");
          return {
            card: started.id!,
            helper: await prisma.run.findFirstOrThrow({ where: { sourceMessageId: started.id } }),
          };
        });
        return {
          card,
          id: helper.id,
          /** Settles it the way the worker does and returns the turn that brings its result. */
          finish: async (text: string) =>
            fixture(async () => {
              await prisma.run.update({ where: { id: helper.id }, data: { status: "completed" } });
              await returnHelperOutcome({ prisma, events, jobs }, helper, {
                status: "completed",
                text,
              });
              return prisma.run.findFirstOrThrow({ where: { delegatedFromRunId: helper.id } });
            }),
        };
      },
      setRun: async (runId: string, data: Prisma.RunUpdateInput) => {
        await fixture(() => prisma.run.update({ where: { id: runId }, data }));
        await realtime.publish(`thread:${threadId}`, "1");
      },
      /** Ends a run the way the worker does: the bot's message, then the status. */
      finish: async (runId: string, text: string, unread?: { messageId: string }) => {
        await fixture(async () => {
          const message = await prisma.$transaction((tx) =>
            createThreadMessageInTransaction(tx, {
              threadId,
              role: "bot",
              botId,
              runId,
              blocks: [{ kind: "text", text }],
            }),
          );
          if (speak)
            await events.append({
              threadId,
              spaceId,
              botId,
              runId,
              type: "thread.message.created",
              payload: { role: "bot", messageId: message.id, blocks: [{ kind: "text", text }] },
            });
          if (unread) {
            const task = await prisma.task.create({
              data: { spaceId, userId, botId, threadId, prompt: "Continue", status: "queued" },
            });
            const next = await prisma.run.create({
              data: {
                spaceId,
                userId,
                botId,
                threadId,
                taskId: task.id,
                status: "queued",
                trigger: "follow_up",
                sourceMessageId: unread.messageId,
              },
            });
            await prisma.steeringMessage.updateMany({
              where: { messageId: unread.messageId },
              data: { runId: next.id },
            });
          }
          await prisma.$transaction(async (tx) => {
            await tx.run.update({ where: { id: runId }, data: { status: "completed" } });
            await tx.steeringMessage.deleteMany({ where: { runId } });
          });
          if (speak)
            await events.append({
              threadId,
              spaceId,
              botId,
              runId,
              type: "run.completed",
              payload: {},
            });
        });
        await realtime.publish(`thread:${threadId}`, "1");
      },
      /** The bot's end_call tool, in a run that goes on with other work. */
      endCall: async (runId: string, farewell: string) => {
        await fixture(() =>
          endCallFromTool(
            { prisma, events } as never,
            { id: runId, spaceId, threadId, botId, trigger: "user" },
            threadId,
            botId,
            { title: "Rozmowa", farewell },
            "call:call-1:live-words",
            false,
          ),
        );
        await realtime.publish(`thread:${threadId}`, "1");
      },
      steered: () =>
        fixture(() =>
          prisma.steeringMessage.findFirst({
            where: { botId },
            orderBy: { createdAt: "desc" },
            select: { messageId: true, runId: true },
          }),
        ),
    };
  }

  it("streams only the bot's visible sentences, without a delegation or duplicate chat writes", async () => {
    const speak = vi.fn(async (_text: string, _signal: AbortSignal) => {});
    const { session, newestRun, progress, finish, chat, toClient } = await connect({
      delegates: false,
      speak,
    });
    session.hear("What is the forecast?");
    const run = await newestRun(1);
    await progress(run.id, { thinkingDelta: "Private. Never spoken." });
    await progress(run.id, { text: "Checking. Still private.", streaming: true });
    await progress(run.id, {
      text: "It is sunny. Expect",
      streaming: true,
      shown: true,
    });
    await vi.waitFor(() =>
      expect(speak.mock.calls.map(([text]) => text)).toEqual(["It is sunny."]),
    );
    expect(await chat()).toEqual(["user: What is the forecast?"]);
    const answer = "It is sunny. Expect showers tonight.";
    await finish(run.id, answer);
    await vi.waitFor(() =>
      expect(speak.mock.calls.map(([text]) => text)).toEqual([
        "It is sunny.",
        "Expect showers tonight.",
      ]),
    );
    expect(await chat()).toEqual(["user: What is the forecast?", `bot: ${answer}`]);
    await vi.waitFor(() =>
      expect(
        toClient.flatMap((event) => (event.type === "transcript" ? [event.text] : [])),
      ).toEqual(["What is the forecast?", "It is sunny.", "Expect showers tonight."]),
    );
  });

  it.each([false, true])(
    "speaks only the follow-up answer after queue cleanup (already finished: %s)",
    async (alreadyFinished) => {
      const speak = vi.fn(async (_text: string) => {});
      const { session, newestRun, steered, finish, chat } = await connect({
        delegates: false,
        speak,
      });
      session.hear("What is the forecast?");
      const first = await newestRun(1);
      session.emit({ type: "speech_started", itemId: "b" });
      session.emit({ type: "transcript", speaker: "party", itemId: "b", text: "And tomorrow?" });
      if (!alreadyFinished) session.emit({ type: "transcription_idle" });
      await vi.waitFor(async () => expect((await steered())?.runId).toBe(first.id));
      await finish(first.id, "Sunny today.", (await steered())!);
      await finish((await newestRun(2)).id, "Rain tomorrow.");
      if (alreadyFinished) session.emit({ type: "transcription_idle" });
      await vi.waitFor(() => expect(speak).toHaveBeenCalled());
      expect(speak.mock.calls.map(([text]) => text)).toEqual(["Rain tomorrow."]);
      expect(await chat()).toEqual([
        "user: What is the forecast?",
        "user: And tomorrow?",
        "bot: Sunny today.",
        "bot: Rain tomorrow.",
      ]);
    },
  );

  it("recovers the reply after a second handoff finishes between notifications", async () => {
    const speak = vi.fn(async (_text: string) => {});
    const { session, newestRun, steered, finish, waitForAnswer, realtime, threadId } =
      await connect({ delegates: false, speak });
    session.hear("What is the forecast?");
    const first = await newestRun(1);
    session.hear("And tomorrow?");
    await vi.waitFor(async () => expect((await steered())?.runId).toBe(first.id));
    const unread = (await steered())!;
    await finish(first.id, "Sunny today.", unread);
    const second = await newestRun(2);
    await waitForAnswer(second.id);
    await vi.waitFor(() =>
      expect(speak.mock.calls.map(([line]) => line)).toEqual([
        LIVE_VOICE_TOOL_REPLIES.needsApproval,
      ]),
    );

    // The next notification arrives after the last run has already cleaned up the queue.
    const quiet = vi.spyOn(realtime, "publish").mockResolvedValue(undefined);
    await finish(second.id, "Still checking.", unread);
    await finish((await newestRun(3)).id, "Rain tomorrow.");
    quiet.mockRestore();
    await realtime.publish(`thread:${threadId}`, "1");
    await vi.waitFor(() => expect(speak).toHaveBeenCalledTimes(2));
    expect(speak.mock.calls[1]?.[0]).toBe("Rain tomorrow.");
  });

  it.each([false, true])(
    "keeps speaking after a chat approval (queued turn: %s)",
    async (queued) => {
      const speak = vi.fn(
        async (
          text: string,
          _signal: AbortSignal,
          writeAudio: (payload: string) => Promise<void>,
        ) => {
          await writeAudio(Buffer.from(text).toString("base64"));
        },
      );
      const { session, newestRun, waitForAnswer, steered, finish, toClient } = await connect({
        delegates: false,
        speak,
      });
      session.hear("Start the export.");
      const run = await newestRun(1);
      if (queued) {
        session.hear("Include this week.");
        await vi.waitFor(async () => expect((await steered())?.runId).toBe(run.id));
      }
      await waitForAnswer(run.id);
      await vi.waitFor(() =>
        expect(speak.mock.calls.map(([line]) => line)).toEqual([
          LIVE_VOICE_TOOL_REPLIES.needsApproval,
        ]),
      );
      const answer = "The export is ready.";
      await finish(run.id, answer);
      await vi.waitFor(() =>
        expect(
          toClient.flatMap((event) =>
            event.type === "audio" ? [Buffer.from(event.payload, "base64").toString()] : [],
          ),
        ).toEqual([LIVE_VOICE_TOOL_REPLIES.needsApproval, answer]),
      );
    },
  );

  it("streams the reply to the device that took the call back", async () => {
    const { session, client, newestRun, finish, comeBack } = await connect({
      delegates: false,
      resume: true,
      speak: (text, _signal, writeAudio) => writeAudio(Buffer.from(text).toString("base64")),
    });
    session.hear("Is it ready?");
    const run = await newestRun(1);
    client.terminate();
    await once(client, "close");
    const { toClient } = await comeBack({ recorded: ["AAAA"] });
    const answer = "It is ready.";
    await finish(run.id, answer);
    await vi.waitFor(() =>
      expect(toClient.filter((event) => event.type === "audio")).toEqual([
        { type: "audio", payload: Buffer.from(answer).toString("base64"), seq: expect.any(Number) },
      ]),
    );
    expect(session.audio).toEqual(["AAAA"]);
  });

  it("withholds both spoken words and captions if chat access was revoked", async () => {
    const speak = vi.fn(async () => {});
    const { session, newestRun, finish, revoke, client, toClient } = await connect({
      delegates: false,
      speak,
    });
    session.hear("Read my calendar.");
    const run = await newestRun(1);
    revoke();
    await finish(run.id, "Private meeting.");
    await vi.waitFor(() => expect(client.readyState).toBe(client.CLOSED));
    expect(speak).not.toHaveBeenCalled();
    expect(toClient).not.toContainEqual(expect.objectContaining({ speaker: "bot" }));
  });

  it("keeps a late transcript in chat without restarting playback over the caller", async () => {
    const speak = vi.fn(async () => {});
    const { session, newestRun, finish, chat, toClient } = await connect({
      delegates: false,
      speak,
    });
    expect(toClient).toContainEqual(
      expect.objectContaining({ type: "ready", clientFarewell: true }),
    );
    session.emit({ type: "speech_started", itemId: "b" });
    session.emit({
      type: "transcript",
      speaker: "party",
      itemId: "a",
      text: "One.",
    });
    await finish((await newestRun(1)).id, "First reply.");
    session.emit({
      type: "transcript",
      speaker: "party",
      itemId: "b",
      text: "Two.",
    });
    session.emit({ type: "transcription_idle" });
    await finish((await newestRun(2)).id, "Second reply.");
    await vi.waitFor(() => expect(speak).toHaveBeenCalledOnce());
    expect(speak).toHaveBeenCalledWith(
      "Second reply.",
      expect.any(AbortSignal),
      expect.any(Function),
    );
    expect(await chat()).toEqual([
      "user: One.",
      "bot: First reply.",
      "user: Two.",
      "bot: Second reply.",
    ]);
  });

  it("speaks a completed answer once when the following sound yields no words", async () => {
    const speak = vi.fn(async () => {});
    const { session, newestRun, finish, chat } = await connect({ delegates: false, speak });
    session.emit({ type: "speech_started", itemId: "noise" });
    session.emit({ type: "transcript", speaker: "party", itemId: "a", text: "Hello." });
    await finish((await newestRun(1)).id, "Good morning.");
    expect(speak).not.toHaveBeenCalled();
    session.emit({ type: "transcription_idle" });
    session.emit({ type: "transcription_idle" });
    await vi.waitFor(() => expect(speak).toHaveBeenCalledOnce());
    expect(speak).toHaveBeenCalledWith(
      "Good morning.",
      expect.any(AbortSignal),
      expect.any(Function),
    );
    expect(await chat()).toEqual(["user: Hello.", "bot: Good morning."]);
  });

  it("speaks the saved answer when a run does not stream public text", async () => {
    const speak = vi.fn(async (_text: string, _signal: AbortSignal) => {});
    const { session, newestRun, progress, finish } = await connect({ delegates: false, speak });
    session.hear("Are you there?");
    const run = await newestRun(1);
    await progress(run.id, {
      text: "Private notes. Do not say.",
      streaming: true,
    });
    const text = "Yes, I am here.";
    await finish(run.id, text);
    await vi.waitFor(() => expect(speak.mock.calls.map(([line]) => line)).toEqual([text]));
  });

  it("stops an in-flight utterance immediately when the caller starts talking", async () => {
    const speak = vi.fn(async (_text: string, signal: AbortSignal) => {
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    });
    const { session, newestRun, progress } = await connect({ delegates: false, speak });
    session.hear("Hello");
    const run = await newestRun(1);
    await progress(run.id, {
      text: "Good morning. How",
      streaming: true,
      shown: true,
    });
    await vi.waitFor(() => expect(speak).toHaveBeenCalledTimes(1));
    const signal = speak.mock.calls[0]![1];
    expect(signal.aborted).toBe(false);
    session.emit({ type: "speech_started" });
    expect(signal.aborted).toBe(true);
  });

  it.each([false, true])(
    "seeds only the last two chat lines silently (delegates: %s)",
    async (delegates) => {
      const { session } = await connect({ delegates, recent: true });
      const history = delegates ? session.request.delegation?.context : session.appended[0]?.text;
      expect(history).toMatch(/Which colour.*Green or blue/s);
      expect(history).not.toContain("too old");
      expect(history).not.toContain("private receipt");
      expect(history?.match(/<\/recent_chat>/g)).toHaveLength(1);
      expect(session.request.instructions).not.toContain("Green");
      expect(session.appended.map((a) => a.respond)).toEqual(delegates ? [] : [false]);
    },
  );

  it("tells a delegating model the user's date, time and zone outside its instructions", async () => {
    const { session } = await connect({ delegates: true });
    const { instructions, context } = session.request.delegation!;
    expect(context).toMatch(/\d{4}-\d{2}-\d{2} \d{2}:\d{2} \(UTC\+0[12]:00\), in Europe\/Warsaw/);
    expect(context).toContain("pl-PL");
    expect(instructions).not.toContain("Warsaw");
  });

  const terrace: BotCall = {
    task: 'Run routine "Terrace":\nCall me.\n\n<note>Turn off the alarm</note>',
    reason: "Motion on the terrace",
    opening: "Cześć, ktoś jest na tarasie.",
  };
  it("streams the saved opening once after pickup without asking the bot for another reply", async () => {
    const speak = vi.fn<StreamingVoiceSession["speak"]>((text, _signal, writeAudio) =>
      writeAudio(Buffer.from(text).toString("base64")),
    );
    const { client, toClient, runs, chat } = await connect({
      delegates: false,
      called: terrace,
      speak,
    });
    expect(speak).not.toHaveBeenCalled();
    client.send(JSON.stringify({ type: "playback_ready" }));
    client.send(JSON.stringify({ type: "audio", payload: "CCCC" }));
    await vi.waitFor(() =>
      expect(audioIn(toClient)).toEqual([Buffer.from(terrace.opening).toString("base64")]),
    );
    expect(toClient.filter(({ type }) => type === "transcript")).toMatchObject([
      { speaker: "bot", text: terrace.opening },
    ]);
    await vi.waitFor(async () => expect(await chat()).toContain(`bot: ${terrace.opening}`));
    expect(speak).toHaveBeenCalledTimes(1);
    expect(await runs()).toEqual([]);
  });

  it("speaks first on a call the bot placed, and is heard once the device is on it", async () => {
    const { session, client, runs, toClient } = await connect({ delegates: true, called: terrace });
    const { instructions, context } = session.request.delegation!;
    expect(context).toContain("Motion on the terrace");
    expect(context).not.toContain("Turn off the alarm");
    expect(instructions).not.toContain("terrace");
    expect(session.instructions).toHaveLength(0);
    client.send(JSON.stringify({ type: "playback_ready" }));
    client.send(JSON.stringify({ type: "playback_ready" }));
    await vi.waitFor(() => expect(session.instructions).toHaveLength(1));
    expect(session.instructions[0]).toContain("Cześć, ktoś jest na tarasie.");
    const heard = () =>
      toClient.flatMap((message) => (message.type === "audio" ? [message.payload] : []));
    session.emit({ type: "audio", payload: "AAAA" });
    session.emit({ type: "audio", payload: "BBBB" });
    session.say("Cześć, ktoś jest na tarasie.");
    await vi.waitFor(() => expect(toClient.map(({ type }) => type)).toContain("transcript"));
    expect(session.instructions).toHaveLength(1);
    await vi.waitFor(() => expect(heard()).toEqual(["AAAA", "BBBB"]));
    session.emit({ type: "audio", payload: "DDDD" });
    await vi.waitFor(() => expect(heard()).toEqual(["AAAA", "BBBB", "DDDD"]));
    // What the event says starts no work, even when the model asks for it.
    session.emit({ type: "delegation", callId: "d1" });
    await vi.waitFor(() => expect(session.toolResults).toHaveLength(1));
    expect(await runs()).toEqual([]);
  });

  it("tells a model that calls tools why the bot called along with what to say", async () => {
    const { session, client } = await connect({ delegates: false, called: terrace });
    client.send(JSON.stringify({ type: "audio", payload: "CCCC" }));
    await vi.waitFor(() => expect(session.instructions).toHaveLength(1));
    expect(session.instructions[0]).toContain("Motion on the terrace");
    expect(session.request.instructions).not.toContain("terrace");
  });

  const audioIn = (messages: LiveVoiceServerMessage[]) =>
    messages.flatMap((message) => (message.type === "audio" ? [message.payload] : []));
  const sound = (ms: number, sample: number) =>
    Buffer.alloc(ms * 48, Buffer.from(Int16Array.of(sample).buffer)).toString("base64");

  it("says its first words whole and once when the connection breaks right after pickup", async () => {
    const { session, client, comeBack } = await connect({
      delegates: true,
      resume: true,
      called: terrace,
    });
    client.send(JSON.stringify({ type: "playback_ready" }));
    await vi.waitFor(() => expect(session.instructions).toHaveLength(1));
    session.emit({ type: "audio", payload: "AAAA" });
    client.terminate();
    await vi.waitFor(() => expect(client.readyState).toBe(client.CLOSED));
    session.emit({ type: "audio", payload: "BBBB" });
    const first = await comeBack({ recorded: [sound(80, 0)] });
    await vi.waitFor(() => expect(audioIn(first.toClient)).toEqual(["AAAA", "BBBB"]));
    const received = Math.max(
      ...first.toClient.map((message) => ("seq" in message ? Number(message.seq) : 0)),
    );
    first.client.terminate();
    await vi.waitFor(() => expect(first.client.readyState).toBe(client.CLOSED));
    session.emit({ type: "audio", payload: "CCCC" });
    session.say("Cześć, ktoś jest na tarasie.");
    const second = await comeBack({ received });
    await vi.waitFor(() => expect(second.toClient.map(({ type }) => type)).toContain("transcript"));
    expect(audioIn(second.toClient)).toEqual(["CCCC"]);
    expect(session.instructions).toHaveLength(1);
  });

  const speech = Buffer.from(
    Int16Array.from({ length: 24_000 }, (_, i) => 8_000 * Math.sin(i / 5)).buffer,
  ).toString("base64");

  it("says its first words again when the caller spoke instead of hearing them", async () => {
    const { session, client, comeBack } = await connect({
      delegates: true,
      resume: true,
      called: terrace,
    });
    client.send(JSON.stringify({ type: "playback_ready" }));
    await vi.waitFor(() => expect(session.instructions).toHaveLength(1));
    client.terminate();
    await vi.waitFor(() => expect(client.readyState).toBe(client.CLOSED));
    session.emit({ type: "audio", payload: sound(900, 8_000) });
    session.say("Cześć, ktoś jest na tarasie.");
    const back = await comeBack({ recorded: [speech] });
    session.emit({ type: "party_speaking" });
    session.hear("Halo?");
    await vi.waitFor(() => expect(session.instructions).toHaveLength(2), LULL);
    expect(session.instructions[1]).toContain("did not hear");
    expect(audioIn(back.toClient)).toEqual([]);
  });

  it("still knows why the bot called after the voice service breaks off", async () => {
    const { session, client, toClient, newestSession } = await connect({
      delegates: true,
      called: terrace,
    });
    client.send(JSON.stringify({ type: "playback_ready" }));
    await vi.waitFor(() => expect(session.instructions).toHaveLength(1));
    client.send(JSON.stringify({ type: "audio", payload: sound(80, 0) }));
    session.say("Cześć, ktoś jest na tarasie.");
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now + 60_000);
    try {
      session.emit({ type: "closed", error: "lost", renewable: true });
      await vi.waitFor(() => expect(newestSession()).not.toBe(session));
    } finally {
      clock.mockRestore();
    }
    const context = newestSession().request.delegation?.context;
    expect(context).toContain("Motion on the terrace");
    expect(context).toContain("You: Cześć, ktoś jest na tarasie.");
    expect(newestSession().instructions).toEqual([]);
    expect(toClient.map(({ type }) => type)).not.toContain("closed");
  });

  it("does not greet again when the call comes back", async () => {
    const called = { ...terrace, said: "Cześć, ktoś jest na tarasie." };
    const { session } = await connect({ delegates: true, called });
    expect(session.request.delegation?.context).toContain("Motion on the terrace");
    expect(session.instructions).toEqual([]);
  });

  it("runs the caller's words as their message and speaks the bot's answer", async () => {
    const { session, client, newestRun, finish, chat, toClient } = await connect({
      delegates: true,
    });
    session.hear("Jaki dzień był 11 dni temu?");
    session.emit({ type: "delegation", callId: "d1" });
    session.say("Już sprawdzam.");
    const run = await newestRun(1);
    await vi.waitFor(async () => expect(await chat()).toHaveLength(2));
    await finish(run.id, "To był piątek.");
    await vi.waitFor(() =>
      expect(session.toolResults).toEqual([
        {
          callId: "d1",
          output: resultFor("Jaki dzień był 11 dni temu?", "To był piątek."),
          respond: true,
        },
      ]),
    );
    session.say("To był piątek.", true);
    session.hear("Dzięki.");
    session.say("Proszę.");
    client.send(JSON.stringify({ type: "end" }));

    await vi.waitFor(async () =>
      expect(await chat()).toEqual([
        "user: Jaki dzień był 11 dni temu?",
        "bot: Już sprawdzam.",
        "bot: To był piątek.",
        "user: Dzięki.",
        "bot: Proszę.",
      ]),
    );
    // The screen still shows every spoken line.
    expect(toClient.filter(({ type }) => type === "transcript")).toHaveLength(5);
  });

  it("follows an unread nudge into a continuation after an approval pause", async () => {
    const { session, newestRun, runs, finish, steered, setRun } = await connect({
      delegates: true,
    });
    session.hear("Wyślij maila do Ani.");
    session.emit({ type: "delegation", callId: "d1" });
    const first = await newestRun(1);
    session.hear("I do Tomka.");
    session.emit({ type: "delegation", callId: "d2" });
    await vi.waitFor(() =>
      expect(session.toolResults).toEqual([
        { callId: "d1", output: LIVE_VOICE_DELEGATION_REPLIES.alreadyWorking, respond: false },
      ]),
    );
    expect(await runs()).toHaveLength(1);
    const nudge = await steered();
    expect(nudge?.runId).toBe(first.id);

    await setRun(first.id, { status: "waiting_input" });
    const approval = ["d2", LIVE_VOICE_TOOL_REPLIES.needsApproval];
    await vi.waitFor(() => expect(spoken(session)).toEqual([approval]), LULL);
    await setRun(first.id, { status: "running" });

    // The run ended without reading the addition, so a continuation answers it.
    await finish(first.id, "Wysłałem do Ani.", { messageId: nudge!.messageId });
    const continuation = await newestRun(2);
    await finish(continuation.id, "Wysłałem do Ani i Tomka.");
    // Both answers are told, since the second can be about something else.
    await vi.waitFor(
      () =>
        expect(spoken(session)).toEqual([
          approval,
          ["d2", resultFor("Wyślij maila do Ani.", "Wysłałem do Ani.")],
          ["d2", resultFor("I do Tomka.", "Wysłałem do Ani i Tomka.")],
        ]),
      LULL,
    );
  });

  it("speaks the results of two subagents as each arrives, under what started them", async () => {
    const { session, newestRun, finish, startHelper } = await connect({ delegates: true });
    session.hear("Sprawdź loty do Rzymu.");
    session.emit({ type: "delegation", callId: "d1" });
    const first = await newestRun(1);
    const flights = await startHelper(first.id, "Loty do Rzymu");
    await finish(first.id, "Szukam lotów.");
    await vi.waitFor(() => expect(spoken(session)).toEqual([["d1", "Szukam lotów."]]));

    session.hear("Znajdź też przepis na chleb.");
    session.emit({ type: "delegation", callId: "d2" });
    const second = await newestRun(2);
    const bread = await startHelper(second.id, "Przepis na chleb");
    await finish(second.id, "Szukam przepisu.");
    const breadTurn = await bread.finish("recipe");
    await finish(breadTurn.id, "Mam przepis na chleb.\n\n- mąka\n- woda");
    const flightsTurn = await flights.finish("flights");
    await finish(flightsTurn.id, "Loty do Rzymu są od 300 zł.");
    await vi.waitFor(
      () =>
        expect(spoken(session).slice(1)).toEqual([
          ["d2", "Szukam przepisu."],
          [
            "d2",
            resultFor(
              "Znajdź też przepis na chleb.",
              `Mam przepis na chleb. ${LIVE_VOICE_DELEGATION_REPLIES.restInChat}`,
            ),
          ],
          ["d1", resultFor("Sprawdź loty do Rzymu.", "Loty do Rzymu są od 300 zł.")],
        ]),
      LULL,
    );
  });

  it("speaks what the bot answers while it goes on with the work, and then the result", async () => {
    const { session, newestRun, finish, steered, setRun, threadId } = await connect({
      delegates: true,
    });
    const { prisma, fixture } = db;
    session.hear("Podsumuj raport.");
    session.emit({ type: "delegation", callId: "d1" });
    const run = await newestRun(1);
    session.hear("A która jest strona?");
    session.emit({ type: "delegation", callId: "d2" });
    await vi.waitFor(() => expect(session.toolResults).toHaveLength(1));
    const joined = await steered();
    const progress = (text: string) =>
      fixture(() =>
        prisma.$transaction((tx) =>
          createThreadMessageInTransaction(tx, {
            threadId,
            role: "bot",
            runId: run.id,
            blocks: [{ kind: "text", text }],
            clientNonce: userProgressClientNonce(run.id),
          }),
        ),
      );
    // Written before the bot read the question, so it is no answer to it.
    await progress("Czytam raport.");
    await fixture(() =>
      prisma.steeringMessage.updateMany({
        where: { messageId: joined!.messageId },
        data: { claimedAt: new Date() },
      }),
    );
    await progress("Jestem na trzeciej.");
    await setRun(run.id, { status: "running" });
    await vi.waitFor(() => expect(spoken(session)).toEqual([["d2", "Jestem na trzeciej."]]));
    await finish(run.id, "Raport jest o sprzedaży.");
    await vi.waitFor(
      () =>
        expect(spoken(session).at(-1)).toEqual([
          "d2",
          resultFor("Podsumuj raport. A która jest strona?", "Raport jest o sprzedaży."),
        ]),
      LULL,
    );
    expect(spoken(session)).toHaveLength(2);
  });

  it("says once that a subagent waits for an approval, then speaks its result", async () => {
    const { session, newestRun, finish, startHelper, setRun } = await connect({ delegates: true });
    session.hear("Wyślij maila do Ani.");
    session.emit({ type: "delegation", callId: "d1" });
    const run = await newestRun(1);
    const helper = await startHelper(run.id, "Mail do Ani");
    await finish(run.id, "Piszę maila.");
    await setRun(helper.id, { status: "waiting_input" });
    await setRun(helper.id, { status: "waiting_input" });
    const { needsApproval } = LIVE_VOICE_TOOL_REPLIES;
    await vi.waitFor(() => expect(spoken(session).at(-1)).toEqual(["d1", needsApproval]), LULL);
    const turn = await helper.finish("sent");
    await finish(turn.id, "Mail do Ani wysłany.");
    await vi.waitFor(
      () =>
        expect(spoken(session).map(([, text]) => text)).toEqual([
          "Piszę maila.",
          needsApproval,
          resultFor("Wyślij maila do Ani.", "Mail do Ani wysłany."),
        ]),
      LULL,
    );
  });

  it("keeps the call going when the caller takes a goodbye back", async () => {
    const { session, newestRun, chat, toClient } = await connect({ delegates: true });
    session.emit({ type: "party_speaking" });
    session.hear("To wszystko.");
    session.say("Do usłyszenia!");
    session.emit({ type: "party_speaking" });
    session.hear("A nie, sprawdź jeszcze pogodę.");
    session.emit({ type: "delegation", callId: "d1" });
    await newestRun(1);
    expect(await chat()).toEqual([
      "user: To wszystko.",
      "bot: Do usłyszenia!",
      "user: A nie, sprawdź jeszcze pogodę.",
    ]);
    expect(toClient.map(({ type }) => type)).not.toContain("closed");
  });

  it("closes a call the bot ended, after its goodbye and not its later work", async () => {
    const { session, newestRun, endCall, toClient } = await connect({ delegates: true });
    session.hear("Wystarczy na dziś, możemy już się pożegnać");
    session.emit({ type: "delegation", callId: "d1" });
    const run = await newestRun(1);
    session.say("Już sprawdzam.");
    await endCall(run.id, "Do usłyszenia!");
    await vi.waitFor(
      () => expect(toClient.at(-1)).toEqual(expect.objectContaining({ type: "closed" })),
      LULL,
    );
    expect(spoken(session)).toEqual([["d1", "Do usłyszenia!"]]);
  });

  it("keeps the last unfinished words when the caller hangs up", async () => {
    const { session, client, chat } = await connect({ delegates: true });
    session.unfinished = [{ type: "transcript", speaker: "party", text: "To na razie wszystko" }];
    client.send(JSON.stringify({ type: "end" }));
    await once(client, "close");
    expect(await chat()).toEqual(["user: To na razie wszystko"]);
    await vi.waitFor(() => expect(session.abortedWhileClosing).toBe(false));
  });

  it("goes on with a call whose device comes back, and tells a result from meanwhile once", async () => {
    const { session, client, newestRun, finish, comeBack, runs, chat } = await connect({
      delegates: true,
      resume: true,
    });
    session.hear("Jaki dzień był 11 dni temu?");
    session.emit({ type: "delegation", callId: "d1" });
    const run = await newestRun(1);
    client.terminate();
    await vi.waitFor(() => expect(client.readyState).toBe(client.CLOSED));
    await finish(run.id, "To był piątek.");
    session.say("Już sprawdzam.");
    // More returns in a row than a user may have calls.
    for (let turn = 0; turn < 3; turn += 1) {
      const back = await comeBack({ recorded: ["AAAA"] });
      expect(back.toClient[0]).toEqual({ type: "returned", received: turn && 1 });
      await vi.waitFor(() =>
        expect(back.toClient).toContainEqual(expect.objectContaining({ text: "Już sprawdzam." })),
      );
      if (turn < 2) back.client.terminate();
    }
    await vi.waitFor(
      () =>
        expect(spoken(session)).toEqual([
          ["d1", resultFor("Jaki dzień był 11 dni temu?", "To był piątek.")],
        ]),
      LULL,
    );
    expect(session.audio).toEqual(["AAAA"]);
    expect(await runs()).toHaveLength(1);
    expect(await chat()).toEqual([
      "user: Jaki dzień był 11 dni temu?",
      "bot: To był piątek.",
      "bot: Już sprawdzam.",
    ]);
  });

  it("tells what a noisy connection loss swallowed, unless the caller said something", async () => {
    const { session, client, comeBack } = await connect({ delegates: true, resume: true });
    const miss = async (from: WebSocket, text: string, firstSeq: number) => {
      from.terminate();
      await once(from, "close");
      session.emit({ type: "audio", payload: speech });
      session.say(text);
      return comeBack({ recorded: [speech], firstSeq });
    };
    // Loud, and nothing in it was a word.
    const { client: second } = await miss(client, "Smok mieszkał za górami.", 1);
    const told = [LIVE_VOICE_TOOL_REPLIES.missedWords("Smok mieszkał za górami.")];
    await vi.waitFor(() => expect(session.instructions).toEqual(told), LULL);

    // The model has said it.
    session.say("Smok mieszkał za górami.");
    await miss(second, "Miał zielone łuski.", 2);
    session.emit({ type: "party_speaking" });
    session.hear("Stop, wystarczy.");
    await new Promise((resolve) => setTimeout(resolve, 4_500));
    expect(session.instructions).toEqual(told);
  });

  it("gives a call back only to its own device and user", async () => {
    const { client, comeBack } = await connect({ delegates: true, resume: true });
    client.terminate();
    const over = [
      { type: "closed", error: expect.stringContaining("while you were disconnected") },
    ];
    const other = await db.seed();
    const stranger = { userId: other.userId, spaceId: other.spaceId } as Actor;
    expect((await comeBack({ as: stranger })).toClient).toEqual(over);
    expect((await comeBack({ token: "AAAA" })).toClient).toEqual(over);
    expect((await comeBack()).toClient[0]).toMatchObject({ type: "returned" });
  });

  it("withholds a finished reply when access was revoked during work", async () => {
    const { session, newestRun, finish, revoke, client } = await connect({ delegates: false });
    session.hear("What is on my calendar?");
    session.emit({
      type: "tool_call",
      callId: "t1",
      name: "ask_bot",
      arguments: JSON.stringify({ request: "Read today's calendar" }),
    });
    const run = await newestRun(1);
    revoke();
    await finish(run.id, "Private meeting");
    await vi.waitFor(() => expect(client.readyState).toBe(client.CLOSED));
    expect(session.toolResults).toEqual([]);
  });

  it("still serves models that call tools, and tells them late results", async () => {
    const { session, newestRun, finish, chat, startHelper } = await connect({ delegates: false });
    session.hear("What's on my calendar?");
    session.emit({
      type: "tool_call",
      callId: "t1",
      name: "ask_bot",
      arguments: JSON.stringify({ request: "Read today's calendar" }),
    });
    const run = await newestRun(1);
    const helper = await startHelper(run.id, "Invitations");
    await finish(run.id, "Nothing today.");
    await vi.waitFor(() =>
      expect(session.toolResults).toEqual([
        { callId: "t1", output: "Nothing today.", respond: true },
      ]),
    );
    expect(await chat()).toEqual([
      "user: What's on my calendar?",
      "user: Read today's calendar",
      "bot: subagent",
      "bot: Nothing today.",
    ]);
    const turn = await helper.finish("two");
    await finish(turn.id, "You have two invitations.");
    await vi.waitFor(
      () =>
        expect(session.instructions).toEqual([
          LIVE_VOICE_TOOL_REPLIES.laterNews("You have two invitations."),
        ]),
      LULL,
    );
    expect(session.toolResults).toHaveLength(1);
  });
});
