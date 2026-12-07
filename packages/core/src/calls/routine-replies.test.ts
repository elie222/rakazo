import { describe, expect, it } from "vitest";
import { createRoutineReplyWatch } from "./routine-replies.js";
import { latestSpokenCallReply } from "./voice-chat-groups.js";

const reply = (id: string, runId: string, text: string) => ({
  id,
  role: "bot",
  runId,
  blocks: [{ kind: "text" as const, text }],
});

const started = (runId: string, trigger: string) => ({
  type: "run.started",
  runId,
  payload: { trigger },
});

describe("routine replies", () => {
  it("returns a webhook run's reply once, when the run completes", () => {
    const watch = createRoutineReplyWatch();
    const messages = [reply("m1", "r1", "Good evening.")];
    expect(watch.take(started("r1", "webhook"), [])).toEqual([]);
    expect(watch.take({ type: "thread.message.created", runId: "r1" }, messages)).toEqual([]);
    expect(watch.take({ type: "run.completed", runId: "r1" }, messages)).toEqual([
      { messageId: "m1", text: "Good evening." },
    ]);
    expect(watch.take({ type: "run.completed", runId: "r1" }, messages)).toEqual([]);
  });

  it("waits for a reply that lands after its run completes", () => {
    const watch = createRoutineReplyWatch();
    watch.seed([{ id: "r1", trigger: "webhook" }]);
    expect(watch.take({ type: "run.completed", runId: "r1" }, [])).toEqual([]);
    expect(
      watch.take({ type: "thread.message.created", runId: "r1" }, [reply("m1", "r1", "Hello.")]),
    ).toEqual([{ messageId: "m1", text: "Hello." }]);
  });

  it("ignores other runs and runs that fail", () => {
    const watch = createRoutineReplyWatch();
    const messages = [reply("m1", "r1", "Typed answer."), reply("m2", "r2", "Partial.")];
    watch.take(started("r1", "user"), messages);
    watch.take(started("r2", "webhook"), messages);
    expect(watch.take({ type: "run.completed", runId: "r1" }, messages)).toEqual([]);
    expect(watch.take({ type: "run.failed", runId: "r2" }, messages)).toEqual([]);
  });

  it("keeps the call's own answer findable when a routine reply lands before it", () => {
    const watch = createRoutineReplyWatch();
    const turn = { ...reply("m1", "r1", "Status?"), role: "user", callId: "call-1" };
    const messages = [turn, reply("m2", "r2", "Hello."), reply("m3", "r1", "All done.")];
    watch.take(started("r2", "webhook"), messages);
    expect(latestSpokenCallReply(messages, "call-1")).toBeUndefined();
    expect(latestSpokenCallReply(watch.without(messages), "call-1")?.id).toBe("m3");
  });
});
