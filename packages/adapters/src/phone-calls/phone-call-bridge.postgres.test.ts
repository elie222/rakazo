import { EventEmitter } from "node:events";
import type {
  RealtimeVoiceEvent,
  RealtimeVoiceSession,
  RealtimeVoiceSessionRequest,
} from "@rakazo/adapter-kit";
import { phoneCallRecoverJobKey } from "@rakazo/adapter-kit";
import { deferred, flush } from "@rakazo/core/test-async";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { InMemoryRealtimeFanout } from "../notifications/realtime.js";
import { GraphileJobPublisher } from "../runs/wakeups/wakeup.js";
import { USER_MISSED_NOTE } from "./call-agent.prompt.js";
import {
  CALLER_NAME,
  fakeJobs,
  phoneCallFixture,
  postgresOnly,
} from "./phone-call.test-support.js";
import { PhoneCallBridge } from "./phone-call-bridge.js";
import { hashToken } from "./phone-call-identity.js";
import { phoneCallTopic } from "./phone-call-service.js";
import { phoneTakeoverStep, stopRingingUser, takeOverPhoneCall } from "./phone-call-takeover.js";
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
  finishInput?: () => Promise<void>;

  constructor(
    readonly request: Omit<RealtimeVoiceSessionRequest, "apiKey">,
    private readonly heard: () => void,
  ) {}

  appendAudio(payload: string) {
    this.audio.push(payload);
    this.heard();
    return true;
  }

  instruct(text: string) {
    this.instructions.push(text);
  }

  toolResult(callId: string, output: string, respond: boolean) {
    this.toolResults.push({ callId, output, respond });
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

  async function connect(beforeOpen?: () => Promise<void>) {
    const realtime = new InMemoryRealtimeFanout();
    const { calls, telephony } = db.service({ realtime });
    const run = await db.seed();
    const callId = await db.placed(calls, run);
    const { externalId } = await db.row(callId);
    const dialed = telephony.calls.get(externalId!)!;
    const sessions: FakeSession[] = [];
    const firstAudio = deferred();
    const jobs = fakeJobs();
    const makeBridge = () =>
      new PhoneCallBridge({
        prisma: db.prisma,
        jobs,
        realtime,
        service: calls,
        openRealtime: async (_owner, request) => {
          await beforeOpen?.();
          const session = new FakeSession(request, () => firstAudio.resolve());
          sessions.push(session);
          return session;
        },
      });
    const bridge = makeBridge();
    const socket = new FakeSocket();
    const authenticated = vi.fn();
    bridge.accept(socket as unknown as WebSocket, authenticated);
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
      await firstAudio.promise;
      expect(sessions[0]?.audio).toEqual([GREETING]);
      return sessions[0]!;
    }
    return {
      run,
      calls,
      telephony,
      callId,
      externalId: externalId!,
      jobs,
      bridge,
      makeBridge,
      socket,
      sessions,
      start,
      started,
      authenticated,
      realtime,
    };
  }

  /**
   * Puts the jobs of the service and the bridge on the real queue, where each replaces the call's
   * recover job, and reads the count of unopened streams from it.
   */
  function countOnQueue({ calls, jobs, callId }: Awaited<ReturnType<typeof connect>>) {
    const queue = new GraphileJobPublisher(db.pool);
    for (const fake of [calls.deps.jobs, jobs])
      vi.mocked(fake.enqueueIn).mockImplementation((tx, job) => queue.enqueueIn(tx, job));
    return async () => {
      const { rows } = await db.pool.query<{ unopened: number }>(
        "select payload->'unopened' as unopened from graphile_worker._private_jobs where key = $1",
        [phoneCallRecoverJobKey(callId)],
      );
      return rows[0]?.unopened;
    };
  }

  it("refuses a stream with the wrong token", async () => {
    const { bridge, socket, sessions, start, authenticated } = await connect();
    start("not-the-token");
    await vi.waitFor(() => expect(socket.closedWith).toBe(1008));
    await bridge.drain();
    expect(sessions).toHaveLength(0);
    expect(authenticated).not.toHaveBeenCalled();
    expect(socket.listenerCount("message")).toBe(0);
  });

  it("does not open a voice session if the call ended during setup", async () => {
    const { bridge, calls, socket, sessions, start, externalId } = await connect();
    vi.spyOn(calls, "answered").mockImplementationOnce(async () => {
      await calls.observe({ externalId, status: "completed" });
    });
    start();
    await vi.waitFor(() => expect(socket.closedWith).toBe(1000));
    await bridge.drain();
    expect(sessions).toHaveLength(0);
  });

  it("keeps opening speech when completion commits before socket authentication", async () => {
    const { bridge, calls, callId, socket, sessions, start, externalId, realtime } =
      await connect();
    const unsubscribe = await realtime.subscribe(phoneCallTopic(callId), () => {
      start();
      socket.receive({ event: "media", media: { payload: GREETING, track: "inbound" } });
      socket.receive({ event: "stop" });
    });
    await calls.observe({ externalId, status: "completed" });
    await unsubscribe();
    await bridge.drain();
    expect(sessions[0]?.audio).toEqual([GREETING]);
    expect((await db.row(callId)).wakePending).toBe(false);
  });

  it("replays a short call when the terminal callback deferred the wake to media", async () => {
    const { bridge, calls, callId, socket, sessions, start, externalId } = await connect();
    vi.spyOn(calls, "answered").mockImplementationOnce(async () => {
      await calls.observe({ externalId, status: "completed" });
      expect((await db.row(callId)).wakePending).toBe(true);
    });
    start();
    socket.receive({ event: "media", media: { payload: GREETING, track: "inbound" } });
    await bridge.drain();
    expect(sessions[0]?.audio).toEqual([GREETING]);
    expect(sessions[0]?.closed).toBe(true);
    expect(socket.sent).toEqual([]);
    expect((await db.row(callId)).wakePending).toBe(false);
  });

  it("uses the provider's connection time when it answers during setup", async () => {
    const { bridge, calls, socket, run, callId, started } = await connect();
    const base = Date.now();
    const answered = calls.answered.bind(calls);
    vi.spyOn(calls, "answered").mockImplementationOnce(async (call) => {
      await answered(call, new Date(base - 30_000));
      await answered(call);
    });
    const session = await started();
    const clock = vi.spyOn(Date, "now").mockReturnValue(base + 60_000);
    try {
      await calls.say(run, callId, "Later guidance");
      clock.mockReturnValue(base + 65_000);
      socket.receive({ event: "stop" });
      session.emit({ type: "speech_started", itemId: "opening", audioStartMs: 1000 });
      session.emit({ type: "transcript", itemId: "opening", speaker: "party", text: "Hello" });
    } finally {
      clock.mockRestore();
    }
    await bridge.drain();
    const { lines } = await calls.transcript(run, callId);
    expect(lines.map((line) => line.text)).toEqual(["Hello", "Later guidance"]);
    expect(lines[0]?.atMs).toBeGreaterThanOrEqual(30_000);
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

  it("forgets the streams nobody took up once the agent is on the line", async () => {
    const { started, jobs, callId, socket, bridge } = await connect();
    await started();
    expect(jobs.enqueueIn).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ payload: { callId, unopened: 0 } }),
    );
    socket.receive({ event: "stop" });
    await bridge.drain();
  });

  it("does not count a stream whose server stops while the worker still holds the call", async () => {
    const connected = await connect();
    const { bridge, calls, socket, start, callId, externalId, telephony, authenticated } =
      connected;
    const unopened = countOnQueue(connected);
    // The first stream never opened.
    await calls.observe({ externalId, status: "answered" });
    expect(await unopened()).toBe(1);
    const redirect = vi.spyOn(telephony, "redirectCall");
    redirect.mockImplementationOnce(async (_id, { parameters }) => {
      start(parameters.token);
      await vi.waitFor(() => expect(authenticated).toHaveBeenCalled());
      socket.close();
      await bridge.drain();
      throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
    });
    await expect(calls.recover(callId, "recover", await unopened())).rejects.toThrow("timed out");
    await db.fixture(() =>
      db.prisma.phoneCall.update({ where: { id: callId }, data: { handoverUntil: new Date(0) } }),
    );
    await calls.recover(callId, "recover", await unopened());
    expect(redirect).toHaveBeenCalledTimes(2);
    expect((await db.row(callId)).status).toBe("connected");
  });

  it("does not count the first stream when it opens before the answer is reported", async () => {
    const connected = await connect();
    const unopened = countOnQueue(connected);
    await connected.started();
    expect((await db.row(connected.callId)).status).toBe("connected");
    expect(await unopened()).toBe(0);
    await connected.bridge.drain();
  });

  it("sends keypad digits only to the phone network", async () => {
    const { run, bridge, calls, callId, socket, started } = await connect();
    const session = await started();
    session.emit({
      type: "tool_call",
      callId: "keys",
      name: "press_keys",
      arguments: JSON.stringify({ digits: "12 34#" }),
    });
    await vi.waitFor(() => expect(session.toolResults).toHaveLength(1));
    expect(socket.sent).toContain(twilioMediaCodec.keys(STREAM, "1234#"));
    const { lines } = await calls.transcript(run, callId);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.text).not.toMatch(/[0-9#]/);
    await bridge.drain();
  });

  it("keeps a rapid resume behind a slow hold write", async () => {
    const { run, bridge, calls, callId, socket, started } = await connect();
    const session = await started();
    const release = deferred();
    const setStatus = calls.setStatus.bind(calls);
    const writes = vi
      .spyOn(calls, "setStatus")
      .mockImplementationOnce(async (call, status, lease) => {
        await release.promise;
        return setStatus(call, status, lease);
      });
    session.emit({ type: "tool_call", callId: "hold", name: "wait_on_hold", arguments: "{}" });
    session.emit({ type: "audio", payload: GREETING });
    expect(socket.sent).toEqual([twilioMediaCodec.clear(STREAM)]);
    session.emit({ type: "tool_call", callId: "resume", name: "person_answered", arguments: "{}" });
    session.emit({ type: "audio", payload: GREETING });
    expect(socket.sent).toEqual([twilioMediaCodec.clear(STREAM)]);
    await vi.waitFor(() => expect(writes).toHaveBeenCalledOnce());
    expect(session.toolResults).toHaveLength(0);
    release.resolve();
    await vi.waitFor(() =>
      expect(session.toolResults.map((result) => result.callId)).toEqual(["hold", "resume"]),
    );
    session.emit({ type: "audio", payload: GREETING });
    expect(socket.sent.at(-1)).toBe(twilioMediaCodec.audio(STREAM, GREETING));
    await bridge.drain();
    expect((await db.row(callId)).status).toBe("connected");
    expect((await db.card(run, callId))?.status).toBe("connected");
  });

  it("does not request a greeting for a resume superseded by another hold", async () => {
    const { bridge, started } = await connect();
    const session = await started();
    session.emit({ type: "tool_call", callId: "resume", name: "person_answered", arguments: "{}" });
    session.emit({ type: "tool_call", callId: "hold", name: "wait_on_hold", arguments: "{}" });
    await vi.waitFor(() => expect(session.toolResults).toHaveLength(2));
    expect(session.toolResults[0]?.respond).toBe(false);
    await bridge.drain();
  });

  it("keeps audio muted until a failed resume is successfully retried", async () => {
    const { bridge, calls, callId, socket, started } = await connect();
    const session = await started();
    session.emit({ type: "tool_call", callId: "hold", name: "wait_on_hold", arguments: "{}" });
    await vi.waitFor(() => expect(session.toolResults).toHaveLength(1));
    vi.spyOn(calls, "setStatus").mockRejectedValueOnce(new Error("rollback"));
    session.emit({ type: "tool_call", callId: "resume", name: "person_answered", arguments: "{}" });
    await vi.waitFor(() => expect(session.toolResults).toHaveLength(2));
    session.emit({ type: "audio", payload: GREETING });
    expect(socket.sent).toEqual([twilioMediaCodec.clear(STREAM)]);
    expect((await db.row(callId)).status).toBe("on_hold");
    session.emit({ type: "tool_call", callId: "again", name: "person_answered", arguments: "{}" });
    await vi.waitFor(() => expect(session.toolResults).toHaveLength(3));
    session.emit({ type: "audio", payload: GREETING });
    expect(socket.sent.at(-1)).toBe(twilioMediaCodec.audio(STREAM, GREETING));
    expect((await db.row(callId)).status).toBe("connected");
    await bridge.drain();
  });

  it.each(["disconnect", "drain"])(
    "persists the local mute after a failed hold on %s",
    async (reason) => {
      const { socket, bridge, calls, started, callId, telephony, externalId } = await connect();
      const session = await started();
      vi.spyOn(calls, "setStatus").mockRejectedValueOnce(new Error("rollback"));
      session.emit({ type: "tool_call", callId: "hold", name: "wait_on_hold", arguments: "{}" });
      await vi.waitFor(() => expect(session.toolResults).toHaveLength(1));
      if (reason === "disconnect") socket.close();
      await bridge.drain();
      expect((await db.row(callId)).status).toBe("on_hold");
      expect(telephony.calls.get(externalId)?.redirects).toHaveLength(
        reason === "disconnect" ? 0 : 1,
      );
    },
  );

  it.each([false, true])(
    "ends the call if the replacement cannot inherit the mute (hangup write failed: %s)",
    async (failed) => {
      const { bridge, calls, started, callId, telephony, externalId } = await connect();
      const session = await started();
      vi.spyOn(calls, "setStatus").mockRejectedValue(new Error("rollback"));
      if (failed) vi.spyOn(calls, "requestHangup").mockRejectedValueOnce(new Error("offline"));
      session.emit({ type: "tool_call", callId: "hold", name: "wait_on_hold", arguments: "{}" });
      await vi.waitFor(() => expect(session.toolResults).toHaveLength(1));
      await bridge.drain();
      expect(await db.row(callId)).toMatchObject({ status: "ended", endReason: "failed" });
      expect(telephony.calls.get(externalId)?.redirects).toHaveLength(0);
      expect(session.closed).toBe(true);
    },
  );

  it("stays muted after a failed hold and refuses a resume after hangup intent", async () => {
    const { bridge, calls, callId, socket, started, run } = await connect();
    const session = await started();
    vi.spyOn(calls, "setStatus").mockRejectedValueOnce(new Error("rollback"));
    session.emit({ type: "tool_call", callId: "hold", name: "wait_on_hold", arguments: "{}" });
    await vi.waitFor(() => expect(session.toolResults).toHaveLength(1));
    session.emit({ type: "audio", payload: GREETING });
    expect(socket.sent).toEqual([twilioMediaCodec.clear(STREAM)]);
    await calls.requestHangup(callId, { actor: run });
    session.emit({ type: "tool_call", callId: "resume", name: "person_answered", arguments: "{}" });
    await vi.waitFor(() => expect(session.closed).toBe(true));
    expect(session.toolResults).toHaveLength(1);
    await bridge.drain();
  });

  it("keeps the bridge open for provider hangup when settling the card fails", async () => {
    const { bridge, calls, telephony, socket, started } = await connect();
    const session = await started();
    const release = deferred();
    vi.spyOn(calls, "finish").mockRejectedValueOnce(new Error("failed to settle"));
    const hangUp = vi.spyOn(telephony, "hangUp").mockReturnValueOnce(release.promise);
    session.emit({ type: "tool_call", callId: "finish", name: "end_call", arguments: "{}" });
    const draining = bridge.drain();
    try {
      await vi.waitFor(() => expect(hangUp).toHaveBeenCalledOnce());
      await flush();
      expect(socket.closedWith).toBeUndefined();
    } finally {
      release.resolve();
      await draining;
    }
    expect(socket.closedWith).toBe(1000);
  });

  it("redirects on drain if saving the hangup rolls back", async () => {
    const { bridge, calls, telephony, externalId, started } = await connect();
    const session = await started();
    vi.spyOn(calls, "requestHangup").mockRejectedValueOnce(new Error("unavailable"));
    session.emit({ type: "tool_call", callId: "finish", name: "end_call", arguments: "{}" });
    await bridge.drain();
    expect(telephony.calls.get(externalId)?.redirects).toHaveLength(1);
  });

  it("keeps the agent live when the hangup request cannot be saved", async () => {
    const { bridge, calls, telephony, externalId, started } = await connect();
    const session = await started();
    vi.spyOn(calls, "requestHangup").mockRejectedValueOnce(new Error("unavailable"));
    session.emit({ type: "tool_call", callId: "first", name: "end_call", arguments: "{}" });
    session.emit({ type: "tool_call", callId: "overlap", name: "wait_on_hold", arguments: "{}" });
    await vi.waitFor(() =>
      expect(session.toolResults).toMatchObject([
        { callId: "overlap", respond: false },
        { callId: "first", respond: true },
      ]),
    );
    expect(telephony.calls.get(externalId)?.status).toBe("answered");
    session.emit({ type: "tool_call", callId: "retry", name: "end_call", arguments: "{}" });
    await bridge.drain();
    expect(telephony.calls.get(externalId)?.status).toBe("completed");
  });

  it("completes an agent retry immediately after a lost hangup acknowledgement", async () => {
    const { bridge, calls, telephony, externalId, started } = await connect();
    const session = await started();
    const request = calls.requestHangup.bind(calls);
    vi.spyOn(calls, "requestHangup").mockImplementationOnce(async (...args) => {
      await request(...args);
      throw new Error("lost acknowledgement");
    });
    session.emit({ type: "tool_call", callId: "first", name: "end_call", arguments: "{}" });
    await vi.waitFor(() => expect(session.toolResults).toHaveLength(1));
    session.emit({ type: "tool_call", callId: "retry", name: "end_call", arguments: "{}" });
    await bridge.drain();
    expect(telephony.calls.get(externalId)?.status).toBe("completed");
  });

  it("transfers a live call when voice setup fails during drain", async () => {
    const { bridge, telephony, externalId, start } = await connect(async () => {
      throw new Error("voice unavailable");
    });
    start();
    await bridge.drain();
    expect(telephony.calls.get(externalId)?.redirects).toHaveLength(1);
    expect(telephony.calls.get(externalId)?.status).not.toBe("completed");
  });

  it("keeps the goodbye playing when a queued resume loses to hangup", async () => {
    const { bridge, calls, started, telephony, externalId } = await connect();
    const session = await started();
    const release = deferred();
    const status = calls.setStatus.bind(calls);
    const result = deferred<boolean>();
    vi.spyOn(calls, "setStatus").mockImplementationOnce(async (...args) => {
      await release.promise;
      const saved = await status(...args);
      result.resolve(saved);
      return saved;
    });
    try {
      session.emit({
        type: "tool_call",
        callId: "resume",
        name: "person_answered",
        arguments: "{}",
      });
      session.emit({ type: "tool_call", callId: "finish", name: "end_call", arguments: "{}" });
      await vi.waitFor(() => expect(session.toolResults).toHaveLength(1));
      release.resolve();
      expect(await result.promise).toBe(false);
      await flush();
      expect(session.closed).toBe(false);
      expect(telephony.calls.get(externalId)?.status).not.toBe("completed");
    } finally {
      release.resolve();
      await bridge.drain();
    }
  });

  it.each(["ended_by_user", "failed"])(
    "retains the %s hangup retry when voice setup and provider hangup fail",
    async (reason) => {
      const opening = deferred();
      const release = deferred();
      const { run, bridge, calls, telephony, callId, externalId, start } = await connect(
        async () => {
          opening.resolve();
          await release.promise;
          throw new Error("voice unavailable");
        },
      );
      const hangUp = vi
        .spyOn(telephony, "hangUp")
        .mockRejectedValueOnce(new Error("offline"))
        .mockRejectedValueOnce(new Error("offline"));
      start();
      await opening.promise;
      try {
        if (reason === "ended_by_user")
          await expect(calls.end(run, callId)).rejects.toThrow("offline");
      } finally {
        release.resolve();
        if (reason === "failed") await vi.waitFor(() => expect(hangUp).toHaveBeenCalledTimes(2));
        await bridge.drain();
      }
      expect(hangUp).toHaveBeenCalledTimes(2);
      expect((await db.row(callId)).status).not.toBe("ended");
      await calls.recover(callId);
      expect(telephony.calls.get(externalId)?.status).toBe("completed");
      expect(await db.row(callId)).toMatchObject({ status: "ended", endReason: reason });
    },
  );

  it("retries a transient agent hangup failure without a worker", async () => {
    const { bridge, telephony, callId, externalId, started } = await connect();
    const session = await started();
    const hangUp = vi.spyOn(telephony, "hangUp").mockRejectedValueOnce(new Error("unavailable"));
    session.emit({ type: "tool_call", callId: "finish", name: "end_call", arguments: "{}" });
    await bridge.drain();
    expect(hangUp).toHaveBeenCalledTimes(2);
    expect(telephony.calls.get(externalId)?.status).toBe("completed");
    expect(await db.row(callId)).toMatchObject({ status: "ended", endReason: "completed" });
  });

  it("hangs up with the call agent's outcome", async () => {
    const { run, bridge, telephony, callId, externalId, started, socket } = await connect();
    const hangUp = vi.spyOn(telephony, "hangUp");
    const release = deferred();
    const session = await started();
    session.finishInput = async () =>
      session.emit({ type: "transcript", speaker: "party", text: "Yes" });
    const close = session.close.bind(session);
    vi.spyOn(session, "close").mockImplementation(async () => {
      await release.promise;
      session.emit({ type: "transcript", speaker: "agent", text: "Goodbye" });
      await close();
    });
    session.emit({
      type: "tool_call",
      callId: "tool-1",
      name: "end_call",
      arguments: JSON.stringify({ outcome: "Booked for 7pm" }),
    });
    session.emit({ type: "tool_call", callId: "duplicate", name: "end_call", arguments: "{}" });
    const draining = bridge.drain();
    try {
      await vi.waitFor(async () => {
        expect(telephony.calls.get(externalId)?.status).toBe("completed");
        expect((await db.card(run, callId))?.status).toBe("ended");
      });
      expect((await db.row(callId)).wakePending).toBe(true);
    } finally {
      release.resolve();
      await draining;
    }
    expect((await db.row(callId)).wakePending).toBe(false);
    expect((await db.card(run, callId))?.lines).toBe(1);
    expect(hangUp).toHaveBeenCalledOnce();
    expect(socket.closedWith).toBe(1000);
    expect(telephony.calls.get(externalId)?.redirects).toHaveLength(0);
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

  it("drains a dropped socket before waking the bot on a remote hangup", async () => {
    const { run, bridge, calls, callId, externalId, socket, started } = await connect();
    const session = await started();
    const entered = deferred();
    const release = deferred();
    const append = calls.addLines.bind(calls);
    vi.spyOn(calls, "addLines").mockImplementationOnce(async (call, lines, source) => {
      entered.resolve();
      await release.promise;
      return append(call, lines, source);
    });
    const wakes = () =>
      db.fixture(() =>
        db.prisma.run.count({
          where: { threadId: run.threadId, trigger: "phone_call" },
        }),
      );
    session.emit({ type: "transcript", speaker: "party", text: "Confirmed" });
    await entered.promise;
    socket.close(1000);
    const drained = vi.fn();
    const draining = bridge.drain().then(drained);
    try {
      await calls.observe({ externalId, status: "completed" });
      await calls.recover(callId);
      expect(await wakes()).toBe(0);
      expect(drained).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await draining;
    }
    expect((await calls.transcript(run, callId)).lines.map((line) => line.text)).toEqual([
      "Confirmed",
    ]);
    expect(await wakes()).toBe(1);
    await calls.recover(callId);
    expect(await wakes()).toBe(1);
  });

  it.each([false, true])(
    "delivers opening audio on setup interruption (socket closed: %s)",
    async (closed) => {
      const { bridge, sessions, socket, start } = await connect();
      start();
      socket.receive({ event: "media", media: { payload: GREETING, track: "inbound" } });
      if (closed) socket.close(1006);
      else socket.receive({ event: "stop" });
      await vi.waitFor(() => expect(sessions[0]?.closed).toBe(true));
      await bridge.drain();
      expect(sessions[0]?.audio).toEqual([GREETING]);
    },
  );

  it("replays speech buffered before a terminal callback during voice setup", async () => {
    const opening = deferred();
    const release = deferred();
    const { bridge, calls, externalId, sessions, socket, start } = await connect(async () => {
      opening.resolve();
      await release.promise;
    });
    start();
    await opening.promise;
    try {
      socket.receive({ event: "media", media: { payload: GREETING, track: "inbound" } });
      socket.receive({ event: "stop" });
      await calls.observe({ externalId, status: "completed" });
    } finally {
      release.resolve();
      await bridge.drain();
    }
    expect(sessions[0]?.audio).toEqual([GREETING]);
  });

  it.each([false, true])(
    "replays buffered speech before a deploy transfers a newly authenticated call (closed: %s)",
    async (closed) => {
      const { bridge, socket, start, sessions, telephony, externalId } = await connect();
      start();
      socket.receive({ event: "media", media: { payload: GREETING, track: "inbound" } });
      if (closed) socket.close(1006);
      await bridge.drain();
      expect(sessions[0]?.audio).toEqual([GREETING]);
      expect(telephony.calls.get(externalId)?.redirects).toHaveLength(1);
    },
  );

  it("transfers a verified call if HTTP drain closed its socket during the initial lookup", async () => {
    const { bridge, socket, start, telephony, externalId, sessions } = await connect();
    start();
    socket.close(1006);
    await bridge.drain();
    expect(telephony.calls.get(externalId)?.redirects).toHaveLength(1);
    expect(sessions).toHaveLength(0);
  });

  it("refuses a late start after the bridge has drained", async () => {
    const { bridge, socket, start, authenticated } = await connect();
    await bridge.drain();
    start();
    expect(socket.closedWith).toBe(1001);
    expect(authenticated).not.toHaveBeenCalled();
  });

  it("keeps receiving the caller after a remote hangup silences the agent", async () => {
    const { bridge, calls, externalId, socket, started, run, callId } = await connect();
    const session = await started();
    session.finishInput = async () => {
      if (session.audio.length === 2)
        session.emit({ type: "transcript", speaker: "party", text: "Goodbye" });
    };
    try {
      await calls.observe({ externalId, status: "completed" });
      // The notification is asynchronous. Wait until speech no longer clears playback.
      await vi.waitFor(() => {
        const sent = socket.sent.length;
        session.emit({ type: "speech_started" });
        expect(socket.sent).toHaveLength(sent);
      });
      socket.receive({ event: "media", media: { payload: GREETING, track: "inbound" } });
      socket.receive({ event: "stop" });
    } finally {
      await bridge.drain();
    }
    expect((await calls.transcript(run, callId)).lines).toMatchObject([{ text: "Goodbye" }]);
    expect((await db.row(callId)).wakePending).toBe(false);
  });

  it("stops the agent as soon as a user hangup is pending", async () => {
    const { bridge, calls, socket, run, callId, telephony, started } = await connect();
    const session = await started();
    const release = deferred();
    vi.spyOn(telephony, "hangUp").mockReturnValueOnce(release.promise);
    session.finishInput = async () =>
      session.emit({ type: "transcript", speaker: "party", text: "Bye" });
    const ending = calls.end(run, callId);
    try {
      await vi.waitFor(() => expect(session.closed).toBe(true));
      session.emit({ type: "audio", payload: GREETING });
      expect(socket.sent).toHaveLength(0);
      expect((await db.row(callId)).status).not.toBe("ended");
    } finally {
      release.resolve();
      await ending;
      await bridge.drain();
    }
    expect((await calls.transcript(run, callId)).lines.at(-1)?.text).toBe("Bye");
  });

  it("stores a final transcript delivered after media stops and before voice closes", async () => {
    const { bridge, calls, callId, run, socket, started } = await connect();
    const session = await started();
    session.finishInput = async () => {
      await flush();
      if (!session.closed && !session.request.signal?.aborted)
        session.emit({ type: "transcript", speaker: "party", text: "At seven" });
    };
    socket.receive({ event: "stop" });
    await bridge.drain();
    expect((await calls.transcript(run, callId)).lines).toMatchObject([{ text: "At seven" }]);
    expect(session.closed).toBe(true);
  });

  it("honors a stop buffered during setup before handing over", async () => {
    const { bridge, telephony, externalId, socket, start, sessions } = await connect();
    start();
    socket.receive({ event: "media", media: { payload: GREETING, track: "inbound" } });
    socket.receive({ event: "stop" });
    await bridge.drain();
    expect(sessions[0]?.audio).toEqual([GREETING]);
    expect(socket.closedWith).toBe(1000);
    expect(telephony.calls.get(externalId)?.redirects).toHaveLength(0);
  });

  it("does not redirect a stopped stream when draining in the same turn", async () => {
    const { bridge, telephony, externalId, socket, started } = await connect();
    const session = await started();
    socket.receive({ event: "stop" });
    session.emit({ type: "tool_call", callId: "late", name: "end_call", arguments: "{}" });
    await bridge.drain();
    expect(session.toolResults).toEqual([]);
    expect(socket.closedWith).toBe(1000);
    expect(telephony.calls.get(externalId)?.redirects).toHaveLength(0);
  });

  it("retries a final batch without duplicating lines after a lost acknowledgement", async () => {
    const { run, bridge, calls, callId, started, socket } = await connect();
    const session = await started();
    const append = calls.addLines.bind(calls);
    const writes = vi
      .spyOn(calls, "addLines")
      .mockRejectedValueOnce(new Error("transaction rolled back"))
      .mockImplementationOnce(async (...args) => {
        await append(...args);
        // A previous-release writer stores only public line fields.
        const { lines } = await calls.transcript(run, callId);
        await db.fixture(() =>
          db.prisma.phoneCall.update({ where: { id: callId }, data: { transcript: lines } }),
        );
        throw new Error("lost acknowledgement");
      });
    session.emit({ type: "transcript", speaker: "party", text: "Confirmed" });
    session.emit({ type: "audio", payload: GREETING });
    session.emit({ type: "transcript", speaker: "agent", text: "Thank you" });
    socket.receive(JSON.parse(socket.sent.at(-1)!));
    await bridge.drain();
    expect(writes).toHaveBeenCalledTimes(3);
    const { lines } = await calls.transcript(run, callId);
    expect(lines.map((line) => line.text)).toEqual(["Confirmed", "Thank you"]);
    expect(lines[0]).not.toHaveProperty("batchId");
  });

  it.each(["live", "ended", "pending"])(
    "buffers replacement speech through the previous lease (%s)",
    async (state) => {
      const { bridge, makeBridge, telephony, externalId, started, sessions, calls, callId, run } =
        await connect();
      const session = await started();
      const release = deferred();
      const finishing = deferred();
      session.finishInput = async () => {
        finishing.resolve();
        await release.promise;
        session.emit({ type: "transcript", speaker: "party", text: "Last before transfer" });
      };
      const draining = bridge.drain();
      const next = makeBridge();
      const socket = new FakeSocket();
      const authenticated = deferred();
      try {
        await finishing.promise;
        const target = telephony.calls.get(externalId)?.redirects[0];
        expect(target).toBeDefined();
        if (state === "ended") await calls.observe({ externalId, status: "completed" });
        next.accept(socket as unknown as WebSocket, () => authenticated.resolve());
        socket.receive({
          event: "start",
          start: { streamSid: STREAM, callSid: externalId, customParameters: target?.parameters },
        });
        socket.receive({ event: "media", media: { payload: GREETING, track: "inbound" } });
        await authenticated.promise;
        expect(sessions).toHaveLength(1);
        // Twelve seconds of replacement audio while the old lease is still held.
        const frames = state === "live" ? 600 : 1;
        for (let i = 1; i < frames; i++)
          socket.receive({
            event: "media",
            media: { payload: Buffer.alloc(160).toString("base64"), track: "inbound" },
          });
        if (state === "pending") await calls.requestHangup(callId, { actor: run });
        release.resolve();
        await draining;
        await vi.waitFor(() => expect(sessions[1]?.audio).toHaveLength(frames), { timeout: 3000 });
        expect(sessions[1]?.audio[0]).toBe(GREETING);
        expect(sessions[1]?.request.instructions).toContain("Last before transfer");
        if (state === "ended")
          await vi.waitFor(async () => expect((await db.row(callId)).wakePending).toBe(false));
      } finally {
        release.resolve();
        socket.receive({ event: "stop" });
        await Promise.all([draining, next.drain()]);
      }
    },
  );

  it("holds the follow-up across a hangup between media leases", async () => {
    const { bridge, calls, started, callId, externalId, telephony, makeBridge, sessions, run } =
      await connect();
    await started();
    await bridge.drain();
    await calls.observe({ externalId, status: "completed" });
    await calls.wakeAfterMedia(callId, run.threadId);
    expect((await db.row(callId)).wakePending).toBe(true);
    const next = makeBridge();
    const socket = new FakeSocket();
    const ready = deferred();
    next.accept(socket as unknown as WebSocket, () => ready.resolve());
    socket.receive({
      event: "start",
      start: {
        streamSid: STREAM,
        callSid: externalId,
        customParameters: telephony.calls.get(externalId)?.redirects[0]?.parameters,
      },
    });
    await ready.promise;
    socket.receive({ event: "media", media: { payload: GREETING, track: "inbound" } });
    socket.receive({ event: "stop" });
    await next.drain();
    expect(sessions[1]?.audio).toEqual([GREETING]);
    expect((await db.row(callId)).wakePending).toBe(false);
  });

  it.each(["ringing", "joined"])(
    "restores the card when an older worker reconnects the AI while %s",
    async (state) => {
      const { bridge, calls, callId, externalId, makeBridge, sessions, run, socket, started } =
        await connect();
      const session = await started();
      session.emit({ type: "tool_call", callId: "hold", name: "wait_on_hold", arguments: "{}" });
      await vi.waitFor(async () => expect((await db.row(callId)).status).toBe("on_hold"));
      await takeOverPhoneCall(calls, run, callId, "415 555 0123");
      socket.receive({ event: "stop" });
      await bridge.drain();
      if (state === "joined")
        await phoneTakeoverStep(calls, callId, "accepted", (await db.row(callId)).streamTokenHash);
      const token = "replacement";
      await db.fixture(() =>
        db.prisma.phoneCall.update({
          where: { id: callId },
          data: { streamTokenHash: hashToken(token), handoverUntil: new Date(Date.now() + 45_000) },
        }),
      );
      const next = makeBridge();
      const replacement = new FakeSocket();
      next.accept(replacement as unknown as WebSocket);
      replacement.receive({
        event: "start",
        start: { streamSid: STREAM, callSid: externalId, customParameters: { callId, token } },
      });
      await vi.waitFor(() => expect(sessions).toHaveLength(2));
      expect((await db.row(callId)).status).toBe("on_hold");
      expect((await db.card(run, callId))?.takeover).toBeUndefined();
      await calls.say(run, callId, "Please wait");
      replacement.receive({ event: "stop" });
      await next.drain();
    },
  );

  it("resumes the agent with the conversation so far when the user misses a takeover", async () => {
    const { bridge, calls, started, callId, externalId, makeBridge, sessions, run, socket } =
      await connect();
    const session = await started();
    await takeOverPhoneCall(calls, run, callId, "415 555 0123");
    session.emit({ type: "transcript", speaker: "party", text: "Who is joining?" });
    // Dialing the user replaces the stream.
    socket.receive({ event: "stop" });
    await bridge.drain();
    const { streamTokenHash: ring } = await db.row(callId);
    const reply = await phoneTakeoverStep(calls, callId, "finished", ring);
    if (typeof reply === "string" || !("url" in reply)) throw new Error("The AI was not resumed");
    const next = makeBridge();
    const replacement = new FakeSocket();
    next.accept(replacement as unknown as WebSocket);
    replacement.receive({
      event: "start",
      start: { streamSid: STREAM, callSid: externalId, customParameters: reply.parameters },
    });
    await vi.waitFor(() => expect(sessions).toHaveLength(2));
    expect(sessions[1]?.request.instructions).toContain("Who is joining?");
    expect(sessions[1]?.request.instructions).toContain(USER_MISSED_NOTE);
    replacement.receive({ event: "stop" });
    await next.drain();
  });

  it.each([
    "its voice connection drops",
    "it was deleted",
    "it was deleted before anyone answered",
    "it was deleted before the AI is back",
  ])("hangs up itself when %s, as the call can outlive its stream", async (reason) => {
    const { bridge, calls, telephony, callId, externalId, run, start, started, socket } =
      await connect();
    const remove = () => db.fixture(() => db.prisma.phoneCall.delete({ where: { id: callId } }));
    if (reason === "it was deleted before anyone answered") {
      await remove();
      start();
      await vi.waitFor(() => expect(telephony.calls.get(externalId)?.status).toBe("completed"));
      await bridge.drain();
      return;
    }
    const session = await started();
    if (reason === "its voice connection drops") session.emit({ type: "closed", error: "lost" });
    else if (reason === "it was deleted") {
      await remove();
      session.emit({ type: "tool_call", callId: "end", name: "end_call", arguments: "{}" });
    } else {
      await takeOverPhoneCall(calls, run, callId, "415 555 0123");
      socket.receive({ event: "stop" });
      await stopRingingUser(calls, run, callId);
      await remove();
      const customParameters = telephony.calls.get(externalId)!.stream.parameters;
      const back = new FakeSocket();
      bridge.accept(back as unknown as WebSocket);
      back.receive({
        event: "start",
        start: { streamSid: STREAM, callSid: externalId, customParameters },
      });
    }
    await vi.waitFor(() => expect(telephony.calls.get(externalId)?.status).toBe("completed"));
    await bridge.drain();
  });

  it.each(["wait_on_hold", "person_answered", "end_call"])(
    "keeps the agent on when it uses %s before a refused takeover",
    async (name) => {
      const { bridge, calls, started, callId, run, socket } = await connect();
      const session = await started();
      const ringing = deferred();
      const refuse = deferred();
      vi.spyOn(calls.telephony, "ringUser").mockImplementationOnce(async () => {
        ringing.resolve();
        await refuse.promise;
        throw Object.assign(new Error("refused"), { status: 400 });
      });
      const taken = takeOverPhoneCall(calls, run, callId, "415 555 0123");
      const refused = expect(taken).rejects.toMatchObject({ code: "CONFLICT" });
      await ringing.promise;
      const use = (id: string) =>
        session.emit({ type: "tool_call", callId: id, name, arguments: "{}" });
      use("early");
      await vi.waitFor(() => expect(session.toolResults).toHaveLength(1));
      expect(session.toolResults[0]?.output).toMatch(/again/);
      expect(socket.closedWith).toBeUndefined();
      refuse.resolve();
      await refused;
      use("retry");
      await vi.waitFor(() => expect(session.toolResults).toHaveLength(2));
      expect(session.toolResults[1]?.output).not.toMatch(/Could not/);
      await bridge.drain();
    },
  );

  it.each(["after the AI left", "while the AI leaves"])(
    "keeps the call when its process stops and the ring is refused %s",
    async (moment) => {
      const { bridge, calls, telephony, callId, externalId, run, socket, started } =
        await connect();
      const session = await started();
      const ringing = deferred();
      const refuse = deferred();
      vi.spyOn(calls.telephony, "ringUser").mockImplementationOnce(async () => {
        ringing.resolve();
        await refuse.promise;
        throw Object.assign(new Error("refused"), { status: 400 });
      });
      const refused = expect(
        takeOverPhoneCall(calls, run, callId, "415 555 0123"),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      await ringing.promise;
      const redirects = () => telephony.calls.get(externalId)!.redirects;
      const settle = async () => {
        refuse.resolve();
        await refused;
      };
      if (moment === "while the AI leaves")
        session.close = async () => {
          await settle();
          expect(redirects()).toHaveLength(0);
        };
      await bridge.drain();
      await settle();
      expect(socket.closedWith).toBe(1000);
      // The refused ring's job runs whenever a worker takes it.
      await calls.recover(callId);
      expect(redirects()).toHaveLength(1);
      expect((await db.row(callId)).streamTokenHash).toBe(
        hashToken(redirects()[0]!.parameters.token!),
      );
    },
  );

  it("keeps the lease through the final transcript batch after redirect", async () => {
    const { run, bridge, calls, callId, socket, started } = await connect();
    const session = await started();
    const entered = deferred();
    const release = deferred();
    const append = calls.addLines.bind(calls);
    const writes = vi
      .spyOn(calls, "addLines")
      .mockImplementationOnce(async (call, lines, source) => {
        entered.resolve();
        await release.promise;
        return append(call, lines, source);
      });
    const redirect = calls.redirect.bind(calls);
    const redirected = deferred();
    vi.spyOn(calls, "redirect").mockImplementation(async (...args) => {
      socket.receive({ event: "media", media: { payload: GREETING, track: "inbound" } });
      const result = await redirect(...args);
      redirected.resolve();
      return result;
    });
    session.emit({ type: "transcript", speaker: "party", text: "Hello" });
    await entered.promise;
    session.emit({ type: "audio", payload: GREETING });
    session.emit({ type: "transcript", speaker: "agent", text: "A table for two?" });
    socket.receive(JSON.parse(socket.sent.at(-1)!));
    session.emit({ type: "transcript", speaker: "party", text: "At seven?" });
    const draining = bridge.drain();
    await redirected.promise;
    await flush();
    socket.receive({ event: "media", media: { payload: GREETING, track: "inbound" } });
    socket.close();
    await vi.waitFor(() => expect(session.closed).toBe(true));
    await append(
      writes.mock.calls[0]![0],
      [{ speaker: "user", atMs: 60000, text: "By a window" }],
      "user",
    );
    release.resolve();
    await draining;
    expect(writes).toHaveBeenCalledTimes(2);
    expect(session.audio).toEqual([GREETING, GREETING, GREETING]);
    expect((await calls.transcript(run, callId)).lines.map((line) => line.text)).toEqual([
      "Hello",
      "A table for two?",
      "At seven?",
      "By a window",
    ]);
    expect((await db.card(run, callId))?.lines).toBe(4);
  });

  it.each(["skipped", "failed"])("closes the old socket after a %s handover", async (reason) => {
    const { bridge, calls, telephony, callId, socket, started, run, authenticated } =
      await connect();
    await started();
    expect(authenticated).toHaveBeenCalledOnce();
    if (reason === "skipped") await calls.requestHangup(callId, { actor: run });
    else vi.spyOn(telephony, "redirectCall").mockRejectedValueOnce(new Error("offline"));
    const wake = vi.spyOn(calls, "wakeAfterMedia");
    await bridge.drain();
    expect(socket.closedWith).toBe(1000);
    expect(wake).toHaveBeenCalledWith(callId, run.threadId);
  });

  it("cancels a redirect if media stops during token rotation", async () => {
    const { bridge, calls, callId, socket, telephony, externalId, started } = await connect();
    await started();
    const before = await db.row(callId);
    const redirect = calls.redirect.bind(calls);
    vi.spyOn(calls, "redirect").mockImplementationOnce((...args) => {
      const rotating = redirect(...args);
      socket.receive({ event: "stop" });
      return rotating;
    });
    await bridge.drain();
    expect((await db.row(callId)).streamTokenHash).toBe(before.streamTokenHash);
    expect(telephony.calls.get(externalId)?.redirects).toHaveLength(0);
  });

  it("accounts for startup overflow and voice socket congestion in speech timestamps", async () => {
    const { bridge, calls, socket, run, callId, start, sessions } = await connect();
    const frame = {
      event: "media",
      media: { payload: Buffer.alloc(160).toString("base64"), track: "inbound" },
    };
    start();
    for (let i = 0; i < 550; i++) socket.receive(frame);
    await vi.waitFor(() => expect(sessions[0]?.audio).toHaveLength(500));
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 15_000);
    try {
      socket.receive(frame);
      vi.spyOn(sessions[0]!, "appendAudio").mockReturnValueOnce(false);
      socket.receive(frame);
      socket.receive(frame);
      for (const offset of [5000, 10000, 10020]) {
        sessions[0]!.emit({ type: "speech_started", audioStartMs: offset });
        sessions[0]!.emit({ type: "transcript", speaker: "party", text: String(offset) });
      }
    } finally {
      clock.mockRestore();
    }
    socket.receive({ event: "stop" });
    await bridge.drain();
    const { lines } = await calls.transcript(run, callId);
    expect(lines[1]!.atMs - lines[0]!.atMs).toBe(6000);
    expect(lines[2]!.atMs - lines[1]!.atMs).toBe(40);
  });

  it.each([true, false])(
    "marks a queued reply interrupted when the caller cuts in (final transcript: %s)",
    async (final) => {
      const { bridge, calls, started, callId, run } = await connect();
      const session = await started();
      session.emit({ type: "audio", itemId: "reply", payload: GREETING });
      session.emit({ type: "speech_started" });
      if (final)
        session.emit({
          type: "transcript",
          speaker: "agent",
          itemId: "reply",
          text: "A long reply",
        });
      await bridge.drain();
      expect((await calls.transcript(run, callId)).lines).toMatchObject([{ speaker: "note" }]);
    },
  );

  it("only quotes replies acknowledged before the playback queue was cleared", async () => {
    const { bridge, calls, started, callId, run, socket } = await connect();
    const session = await started();
    for (const text of ["Heard", "Still queued"]) {
      session.emit({ type: "audio", itemId: text, payload: GREETING });
      session.emit({ type: "transcript", itemId: text, speaker: "agent", text });
      const mark = JSON.parse(socket.sent.at(-1)!);
      expect(mark.event).toBe("mark");
      if (text === "Still queued") session.emit({ type: "speech_started" });
      socket.receive(mark);
    }
    socket.receive({ event: "stop" });
    await bridge.drain();
    expect((await calls.transcript(run, callId)).lines).toMatchObject([
      { speaker: "agent", text: "Heard" },
      { speaker: "note" },
    ]);
  });

  it("flags late replies with unconfirmed or partial playback", async () => {
    const { bridge, calls, started, callId, run } = await connect();
    const session = await started();
    session.emit({ type: "audio", itemId: "a", payload: GREETING });
    session.emit({ type: "audio", itemId: "b", payload: GREETING });
    session.emit({ type: "audio", itemId: "no-final", payload: GREETING });
    session.finishInput = async () => {
      session.emit({ type: "audio", itemId: "b", payload: GREETING });
      session.emit({ type: "transcript", itemId: "a", speaker: "agent", text: "Hello" });
      session.emit({ type: "transcript", itemId: "b", speaker: "agent", text: "Unfinished reply" });
    };
    await bridge.drain();
    expect((await calls.transcript(run, callId)).lines).toMatchObject([
      { speaker: "note" },
      { speaker: "note" },
      { speaker: "note" },
    ]);
  });

  it("hands a call to another process on drain under a new token", async () => {
    const { bridge, calls, telephony, callId, externalId, socket, started, run } = await connect();
    vi.spyOn(calls, "wakeAfterMedia").mockRejectedValue(new Error("thread lock timeout"));
    const session = await started();
    const before = await db.row(callId);
    session.finishInput = async () => {
      session.emit({ type: "transcript", speaker: "party", text: "Last words" });
      session.emit({ type: "audio", payload: GREETING });
      session.emit({ type: "transcript", speaker: "agent", text: "Unsent reply" });
    };

    await bridge.drain();

    expect((await calls.transcript(run, callId)).lines.at(-1)?.text).toBe("Last words");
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
    await db.fixture(() =>
      db.prisma.phoneCall.update({
        where: { id: callId },
        data: { createdAt: new Date(Date.now() - 30_000) },
      }),
    );
    await calls.say(run, callId, "Ask for a window seat");
    const session = await started();
    session.emit({ type: "transcript", speaker: "party", text: "Hello" });
    expect(session.instructions).toEqual([`From ${CALLER_NAME}: Ask for a window seat`]);

    socket.receive({ event: "stop" });
    await vi.waitFor(() => expect(socket.closedWith).toBe(1000));
    await bridge.drain();
    expect((await calls.transcript(run, callId)).lines).toMatchObject([
      { text: "Ask for a window seat", atMs: 0 },
      { text: "Hello" },
    ]);
  });
});
