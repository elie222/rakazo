import { EventEmitter } from "node:events";
import type {
  RealtimeVoiceEvent,
  RealtimeVoiceSession,
  RealtimeVoiceSessionRequest,
} from "@rakazo/adapter-kit";
import { runAsSystem } from "@rakazo/db";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { InMemoryRealtimeFanout } from "../notifications/realtime.js";
import { CALL_AGENT_TOOL_REPLIES } from "./call-agent.prompt.js";
import {
  CALLER_NAME,
  fakeJobs,
  phoneCallFixture,
  postgresOnly,
} from "./phone-call.test-support.js";
import { PhoneCallBridge } from "./phone-call-bridge.js";
import { twilioMediaCodec } from "./twilio-wire-format.js";

const postgres = postgresOnly ? describe : describe.skip;
const STREAM = "MZ-test";
const GREETING = "aGVsbG8=";

/** The provider's end of a media socket. */
class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  readonly sent: string[] = [];
  closedWith?: number;

  send(message: string) {
    this.sent.push(message);
  }

  close(code?: number) {
    if (this.readyState !== this.OPEN) return;
    this.readyState = 3;
    this.closedWith = code;
    this.emit("close", code);
  }

  receive(message: unknown) {
    this.emit("message", Buffer.from(JSON.stringify(message)));
  }
}

class FakeSession implements RealtimeVoiceSession {
  readonly audio: string[] = [];
  readonly instructions: string[] = [];
  readonly toolResults: { callId: string; output: string; respond: boolean }[] = [];
  closed = false;
  /** What the far end said last, transcribed only after it hung up. */
  lastWords?: string;

  constructor(readonly request: Omit<RealtimeVoiceSessionRequest, "apiKey">) {}

  appendAudio(payload: string) {
    this.audio.push(payload);
  }

  instruct(text: string) {
    this.instructions.push(text);
  }

  toolResult(callId: string, output: string, respond: boolean) {
    this.toolResults.push({ callId, output, respond });
  }

  async finishInput() {
    if (this.lastWords) this.emit({ type: "transcript", speaker: "party", text: this.lastWords });
  }

  async close() {
    this.closed = true;
  }

  emit(event: RealtimeVoiceEvent) {
    this.request.onEvent(event);
  }
}

postgres("phone call bridge (PostgreSQL)", () => {
  const db = phoneCallFixture();
  afterAll(() => db.close());

  async function connect() {
    const realtime = new InMemoryRealtimeFanout();
    const { calls, telephony } = db.service({ realtime });
    const run = await db.seed();
    const callId = await db.placed(calls, run);
    const { externalId } = await db.row(callId);
    const dialed = telephony.calls.get(externalId!)!;
    const sessions: FakeSession[] = [];
    const bridge = new PhoneCallBridge({
      prisma: db.prisma,
      jobs: fakeJobs(),
      realtime,
      service: calls,
      openRealtime: async (_owner, request) => {
        const session = new FakeSession(request);
        sessions.push(session);
        return session;
      },
    });
    const socket = new FakeSocket();
    bridge.accept(socket as unknown as WebSocket);
    const start = (token = dialed.stream.parameters.token) =>
      socket.receive({
        event: "start",
        start: { streamSid: STREAM, callSid: externalId, customParameters: { callId, token } },
      });
    /**
     * Starts the stream and waits until the call agent hears the far end's greeting, which
     * arrives while it is still connecting.
     */
    async function started() {
      start();
      socket.receive({ event: "media", media: { payload: GREETING, track: "inbound" } });
      await vi.waitFor(() => expect(sessions[0]?.audio).toEqual([GREETING]));
      return sessions[0]!;
    }
    return {
      run,
      calls,
      telephony,
      callId,
      externalId: externalId!,
      bridge,
      socket,
      sessions,
      start,
      started,
    };
  }

  it("refuses a stream with the wrong token", async () => {
    const { bridge, socket, sessions, start } = await connect();
    start("not-the-token");
    await vi.waitFor(() => expect(socket.closedWith).toBe(1008));
    await bridge.drain();
    expect(sessions).toHaveLength(0);
    expect(socket.listenerCount("message")).toBe(0);
  });

  it("carries audio both ways until the stream stops", async () => {
    const { bridge, socket, started, callId } = await connect();
    const session = await started();
    expect(session.request.instructions).toContain("Corner Bistro");

    socket.receive({ event: "media", media: { payload: "cGFydHk=", track: "inbound" } });
    session.emit({ type: "audio", payload: "YWdlbnQ=" });
    expect(session.audio).toEqual([GREETING, "cGFydHk="]);
    // The stream starts once the far end answers, whichever status arrived first.
    expect((await db.row(callId)).status).toBe("connected");
    expect(socket.sent).toContain(twilioMediaCodec.audio(STREAM, "YWdlbnQ="));

    socket.receive({ event: "stop" });
    await vi.waitFor(() => expect(socket.closedWith).toBe(1000));
    expect(session.closed).toBe(true);
    await bridge.drain();
  });

  it("hangs up with the call agent's outcome", async () => {
    const { run, bridge, telephony, callId, externalId, started } = await connect();
    const session = await started();
    session.emit({
      type: "tool_call",
      callId: "tool-1",
      name: "end_call",
      arguments: JSON.stringify({ outcome: "Booked for 7pm" }),
    });
    await bridge.drain();

    expect(telephony.calls.get(externalId)?.status).toBe("completed");
    expect(await db.row(callId)).toMatchObject({
      status: "ended",
      endReason: "completed",
      outcome: "Booked for 7pm",
    });
    expect(await db.card(run, callId)).toMatchObject({
      status: "ended",
      outcome: "Booked for 7pm",
    });
  });

  it("keeps the outcome when the other side hangs up during the goodbye", async () => {
    const { run, bridge, calls, telephony, callId, externalId, started } = await connect();
    const session = await started();
    session.emit({
      type: "tool_call",
      callId: "tool-1",
      name: "end_call",
      arguments: JSON.stringify({ outcome: "Booked for 7pm" }),
    });
    // The outcome is saved before the reply, so the hang-up below races the goodbye only.
    await vi.waitFor(() => expect(session.toolResults).toHaveLength(1));
    await calls.observe({ externalId, status: "completed", durationSeconds: 30 });
    await bridge.drain();

    expect(telephony.calls.get(externalId)?.status).toBe("completed");
    expect(await db.row(callId)).toMatchObject({
      status: "ended",
      endReason: "completed",
      outcome: "Booked for 7pm",
    });
    expect(await db.card(run, callId)).toMatchObject({
      status: "ended",
      outcome: "Booked for 7pm",
      durationSeconds: 30,
    });
  });

  it("hands a call to another process on drain under a new token", async () => {
    const { bridge, telephony, callId, externalId, socket, started } = await connect();
    const session = await started();
    const before = await db.row(callId);

    await bridge.drain();

    expect(session.closed).toBe(true);
    // The provider moves the stream; this process leaves the socket to it.
    expect(socket.closedWith).toBeUndefined();
    expect(telephony.calls.get(externalId)?.redirects).toHaveLength(1);
    expect((await db.row(callId)).streamTokenHash).not.toBe(before.streamTokenHash);
    expect(before.status).not.toBe("ended");
    expect((await db.row(callId)).status).toBe(before.status);
  });

  it("passes the user's message to the call agent", async () => {
    const { run, bridge, calls, callId, socket, started } = await connect();
    const session = await started();

    await calls.say(run, callId, "Ask for a window seat");
    await vi.waitFor(() =>
      expect(session.instructions).toEqual([`From ${CALLER_NAME}: Ask for a window seat`]),
    );

    socket.receive({ event: "stop" });
    await vi.waitFor(() => expect(socket.closedWith).toBe(1000));
    await bridge.drain();
  });

  it("records callee opt-out on record_do_not_call, hangs up, and blocks retries", async () => {
    const { run, calls, bridge, telephony, callId, externalId, started } = await connect();
    const session = await started();

    session.emit({
      type: "tool_call",
      callId: "tool-dnc",
      name: "record_do_not_call",
      arguments: JSON.stringify({
        reason: "Stop calling me",
        outcome: "Recipient asked not to be called again.",
      }),
    });
    await bridge.drain();

    expect(telephony.calls.get(externalId)?.status).toBe("completed");
    expect(await db.row(callId)).toMatchObject({
      status: "ended",
      endReason: "completed",
      outcome: "Recipient asked not to be called again.",
    });
    const dnc = await runAsSystem("read do-not-call rows", () =>
      db.prisma.phoneDoNotCall.findMany({ where: { userId: run.userId } }),
    );
    expect(dnc).toHaveLength(1);
    expect(dnc[0]).toMatchObject({
      number: "+14155550100",
      reason: "Stop calling me",
      callId,
    });

    // Any subsequent attempt to call that number is refused before dialing.
    const retry = await db.place(calls, run);
    expect("error" in retry).toBe(true);
    if ("error" in retry) expect(retry.error).toContain("that person asked not to be called");
  });

  it("catches 'stop calling me' transcribed after the callee hangs up", async () => {
    const { run, calls, bridge, socket, callId, externalId, started } = await connect();
    const session = await started();

    session.lastWords = "Stop calling me!";
    socket.receive({ event: "stop" });
    await vi.waitFor(() => expect(socket.closedWith).toBe(1000));
    await bridge.drain();
    await calls.observe({ externalId, status: "completed", durationSeconds: 8 });

    expect(await db.row(callId)).toMatchObject({
      status: "ended",
      endReason: "completed",
      outcome: "That person asked not to be called again and was added to the Do Not Call list.",
    });
    const dnc = await runAsSystem("read do-not-call rows", () =>
      db.prisma.phoneDoNotCall.findMany({ where: { userId: run.userId } }),
    );
    expect(dnc).toHaveLength(1);
    expect(dnc[0]).toMatchObject({
      number: "+14155550100",
      callId,
    });
  });

  it("does not claim an opt-out it could not save", async () => {
    const { calls, bridge, callId, started } = await connect();
    const session = await started();
    vi.spyOn(calls, "recordOptOut").mockRejectedValue(
      Object.assign(new Error("refused"), { status: 400 }),
    );

    session.emit({
      type: "tool_call",
      callId: "tool-dnc",
      name: "record_do_not_call",
      arguments: JSON.stringify({ outcome: "Added to the Do Not Call list." }),
    });
    await bridge.drain();

    expect(session.toolResults).toEqual([
      { callId: "tool-dnc", output: CALL_AGENT_TOOL_REPLIES.optOutUnsaved, respond: false },
    ]);
    expect((await db.row(callId)).outcome).toContain("could not be added to the Do Not Call list");
  });
});
