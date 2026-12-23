import { InMemoryRealtimeFanout } from "@rakazo/adapters";
import { spaceChangesTopic } from "@rakazo/db";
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
