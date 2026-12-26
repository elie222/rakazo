import { InMemoryRealtimeFanout } from "@rakazo/adapters";
import { spaceChangesTopic } from "@rakazo/db";
import { createLogger, createTestSink, getLogger, installLogger } from "@rakazo/logging";
import { expect, it } from "vitest";
import type { ChangeScopes } from "./notification-resume.js";
import { resumeChanges } from "./notification-resume.js";

it("resumes only missed reads and never checkpoints past a change that arrived mid-batch", async () => {
  const scopes: ChangeScopes = new Map([["here", new Set(["pins", "runs"])]]);
  const signal = new AbortController().signal;
  const topic = spaceChangesTopic("here");
  const changes = [{ topic, payload: "pins" }];
  const realtime = Object.assign(new InMemoryRealtimeFanout(), {
    changeCursor: () => String(changes.length),
    changesSince: (id: string) => (id === "expired" ? undefined : changes.slice(Number(id))),
  });
  const open = (cursor: string, user = "alice") =>
    resumeChanges(realtime, scopes, user, cursor, signal);
  const stream = open("");
  expect((await stream.next()).value).toEqual({ spaceChange: "organizations" });
  changes.push({ topic, payload: "runs" });
  await realtime.publish(topic, "runs");
  expect((await stream.next()).value).toEqual({ spaceChange: "pins" });
  expect((await stream.next()).value).toEqual({ spaceChange: "runs" });
  const checkpoint = (await stream.next()).value;
  if (!checkpoint?.checkpoint) throw new Error("Missing initial checkpoint");
  await stream.return(undefined);

  changes.push(
    { topic: spaceChangesTopic("other"), payload: "pins" },
    { topic, payload: "runs" },
    { topic, payload: "pages" },
  );
  const resumed = open(checkpoint.checkpoint);
  expect((await resumed.next()).value).toEqual({ spaceChange: "runs" });
  const caughtUp = (await resumed.next()).value;
  if (!caughtUp?.checkpoint) throw new Error("Missing resume checkpoint");
  await resumed.return(undefined);
  const idle = open(caughtUp.checkpoint);
  expect((await idle.next()).value).toEqual(caughtUp);
  await realtime.publish(topic, "pins");
  expect((await idle.next()).value).toEqual({ spaceChange: "pins" });
  await idle.return(undefined);

  for (const fallback of [
    open(caughtUp.checkpoint, "bob"),
    open(`${caughtUp.checkpoint.split(".")[0]}.expired`),
  ]) {
    expect((await fallback.next()).value).toEqual({ spaceChange: "organizations" });
    expect((await fallback.next()).value).toEqual({ spaceChange: "pins" });
    expect((await fallback.next()).value).toEqual({ spaceChange: "runs" });
    await fallback.return(undefined);
  }
});

it("logs structured resume outcomes without recording cursor values", async () => {
  const previous = getLogger();
  const sink = createTestSink();
  installLogger(createLogger({ service: "test", sinks: [sink] }));
  try {
    const scopes: ChangeScopes = new Map([["here", new Set(["pins"])]]);
    const signal = new AbortController().signal;
    const topic = spaceChangesTopic("here");
    let stats = {
      connected: true,
      historySize: 1,
      evicted: false,
      listenerUptimeMs: 5_000 as number | null,
    };
    const realtime = Object.assign(new InMemoryRealtimeFanout(), {
      changeCursor: () => "secret-cursor-1",
      changesSince: (id: string) =>
        id === "secret-cursor-1" ? [{ topic, payload: "pins" }] : undefined,
      changeHistoryStats: () => stats,
    });

    const initial = resumeChanges(realtime, scopes, "alice", "", signal, {
      clientAttempt: 0,
      clientReason: "initial",
      spacePaused: false,
      rosterEnabled: true,
    });
    expect((await initial.next()).value).toEqual({ spaceChange: "organizations" });
    expect((await initial.next()).value).toEqual({ spaceChange: "pins" });
    const cp = (await initial.next()).value;
    if (!cp?.checkpoint) throw new Error("Missing checkpoint");
    await initial.return(undefined);

    const resumed = resumeChanges(realtime, scopes, "alice", cp.checkpoint, signal, {
      clientAttempt: 1,
      spacePaused: false,
      rosterEnabled: true,
    });
    expect((await resumed.next()).value).toEqual({ spaceChange: "pins" });
    await resumed.return(undefined);

    stats = { connected: false, historySize: 0, evicted: false, listenerUptimeMs: null };
    const disconnected = resumeChanges(
      realtime,
      scopes,
      "alice",
      `${cp.checkpoint.split(".")[0]}.missing`,
      signal,
    );
    await disconnected.next();
    await disconnected.return(undefined);

    stats = { connected: true, historySize: 4096, evicted: true, listenerUptimeMs: 90_000 };
    const evicted = resumeChanges(
      realtime,
      scopes,
      "alice",
      `${cp.checkpoint.split(".")[0]}.missing`,
      signal,
    );
    await evicted.next();
    await evicted.return(undefined);

    const opened = sink.events.filter((e) => e.message === "notifications.subscribe.opened");
    expect(opened.map((e) => [e["notifications.mode"], e["notifications.reason"]])).toEqual([
      ["full_replay", "empty_cursor"],
      ["resumed", "cursor_matched"],
      ["full_replay", "listener_disconnected"],
      ["full_replay", "cursor_missing"],
    ]);
    expect(opened[0]?.["notifications.client_reason"]).toBe("initial");
    expect(opened[1]?.["notifications.missed_events"]).toBe(1);
    expect(opened[3]?.["notifications.history_evicted"]).toBe(true);
    expect(JSON.stringify(opened)).not.toContain("secret-cursor-1");
  } finally {
    installLogger(previous);
  }
});
