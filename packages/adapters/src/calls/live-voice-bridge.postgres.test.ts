import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type {
  RealtimeVoiceEvent,
  RealtimeVoiceSession,
  RealtimeVoiceSessionRequest,
} from "@rakazo/adapter-kit";
import type { Actor, MessageBlock } from "@rakazo/contracts";
import type { LiveVoiceServerMessage } from "@rakazo/contracts/voice-live";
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
import { LIVE_VOICE_DELEGATION_REPLIES } from "./live-voice.prompt.js";
import { LiveVoiceBridge } from "./live-voice-bridge.js";

const postgres = postgresOnly ? describe : describe.skip;

class FakeSession implements RealtimeVoiceSession {
  readonly toolResults: { callId: string; output: string; respond: boolean }[] = [];
  /** Lines the provider still holds when the call ends. */
  unfinished: RealtimeVoiceEvent[] = [];
  abortedWhileClosing?: boolean;
  readonly paced = true;

  constructor(
    readonly request: Omit<RealtimeVoiceSessionRequest, "apiKey">,
    readonly delegates: boolean,
  ) {}

  appendAudio() {
    return true;
  }
  instruct() {}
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
  }
  say(text: string, relayed = false) {
    this.emit({ type: "transcript", speaker: "agent", text, relayed });
  }
}

postgres("live voice bridge (PostgreSQL)", () => {
  const db = phoneCallFixture();
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const close of closers.splice(0)) await close();
  });
  afterAll(() => db.close());

  async function connect({ delegates }: { delegates: boolean }) {
    const { prisma, fixture } = db;
    const realtime = new InMemoryRealtimeFanout();
    const seeded = await db.seed();
    const { threadId, botId, userId, spaceId } = seeded;
    await fixture(async () => {
      await prisma.run.update({ where: { id: seeded.id }, data: { status: "completed" } });
      await prisma.user.update({ where: { id: userId }, data: { timezone: "Europe/Warsaw" } });
    });
    let session: FakeSession | undefined;
    const bridge = new LiveVoiceBridge({
      prisma,
      events: createThreadEvents(prisma, realtime),
      jobs: fakeJobs(),
      realtime,
      authenticate: async () => ({ userId, spaceId }) as Actor,
      trustedOrigin: () => true,
      resolveBotThread: async () => ({ botId, threadId }),
      openRealtime: async (_actor, request) => {
        session = new FakeSession(request, delegates);
        return { provider: "fake", session };
      },
    });
    const http = createServer();
    http.on("upgrade", bridge.handleUpgrade);
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const client = new WebSocket(
      `ws://127.0.0.1:${(http.address() as AddressInfo).port}/api/voice/live?botId=${botId}&callId=call-1&language=pl-PL`,
    );
    const toClient: LiveVoiceServerMessage[] = [];
    client.on("message", (raw) => toClient.push(JSON.parse(raw.toString())));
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
      client,
      toClient,
      runs,
      newestRun: async (count: number) => {
        await vi.waitFor(async () => expect(await runs()).toHaveLength(count));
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
      /** Ends a run the way the worker does: the bot's message, the status, and the words it read. */
      finish: async (runId: string, text: string, unread?: { messageId: string }) => {
        await fixture(async () => {
          await prisma.$transaction((tx) =>
            createThreadMessageInTransaction(tx, {
              threadId,
              role: "bot",
              botId,
              runId,
              blocks: [{ kind: "text", text }],
            }),
          );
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
          await prisma.run.update({ where: { id: runId }, data: { status: "completed" } });
          await prisma.steeringMessage.deleteMany({ where: { runId } });
        });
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

  it("tells the app when the voice cannot be played faster", async () => {
    const { toClient } = await connect({ delegates: true });
    expect(toClient).toContainEqual(expect.objectContaining({ type: "ready", paced: true }));
  });

  it("tells a delegating model the user's date, time and zone outside its instructions", async () => {
    const { session } = await connect({ delegates: true });
    const { instructions, context } = session.request.delegation!;
    expect(context).toMatch(/\d{4}-\d{2}-\d{2} \d{2}:\d{2} \(UTC\+0[12]:00\), in Europe\/Warsaw/);
    expect(context).toContain("pl-PL");
    expect(instructions).not.toContain("Warsaw");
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
        { callId: "d1", output: "To był piątek.", respond: true },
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

  it("keeps a nudge in the run under way, and follows it into a continuation", async () => {
    const { session, newestRun, runs, finish, steered } = await connect({ delegates: true });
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

    // The run ended without reading the addition, so a continuation answers it.
    const read = vi.spyOn(db.prisma.run, "findFirst");
    await finish(first.id, "Wysłałem do Ani.", { messageId: nudge!.messageId });
    const continuation = await newestRun(2);
    await vi.waitFor(() =>
      expect(read).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: continuation.id } }),
      ),
    );
    read.mockRestore();
    await finish(continuation.id, "Wysłałem do Ani i Tomka.");
    await vi.waitFor(() => expect(session.toolResults).toHaveLength(2));
    expect(session.toolResults[1]).toEqual({
      callId: "d2",
      output: "Wysłałem do Ani i Tomka.",
      respond: true,
    });
  });

  it("keeps the call going when the caller takes a goodbye back", async () => {
    const { session, newestRun, chat, toClient } = await connect({ delegates: true });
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

  it("keeps the last unfinished words when the caller hangs up", async () => {
    const { session, client, chat } = await connect({ delegates: true });
    session.unfinished = [{ type: "transcript", speaker: "party", text: "To na razie wszystko" }];
    client.send(JSON.stringify({ type: "end" }));
    await once(client, "close");
    expect(await chat()).toEqual(["user: To na razie wszystko"]);
    await vi.waitFor(() => expect(session.abortedWhileClosing).toBe(false));
  });

  it("still serves models that call tools", async () => {
    const { session, newestRun, finish, chat } = await connect({ delegates: false });
    session.hear("What's on my calendar?");
    session.emit({
      type: "tool_call",
      callId: "t1",
      name: "ask_bot",
      arguments: JSON.stringify({ request: "Read today's calendar" }),
    });
    const run = await newestRun(1);
    await finish(run.id, "Nothing today.");
    await vi.waitFor(() =>
      expect(session.toolResults).toEqual([
        { callId: "t1", output: "Nothing today.", respond: true },
      ]),
    );
    expect(await chat()).toEqual([
      "user: What's on my calendar?",
      "user: Read today's calendar",
      "bot: Nothing today.",
    ]);
  });
});
