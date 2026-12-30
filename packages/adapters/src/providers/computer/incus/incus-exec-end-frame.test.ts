import type { AdapterContext, ComputerRef, ProcessEvent } from "@rakazo/adapter-kit";
import { describe, expect, it } from "vitest";
import { FakeIncus, providerFor, running } from "./incus-sandbox.test-support.js";

const context: AdapterContext = {
  operationId: "operation",
  traceId: "trace",
  spaceId: "space",
  userId: "user",
  signal: new AbortController().signal,
};

const computer: ComputerRef = {
  id: "box",
  botId: "bot-a",
  kind: "incus",
  providerRef: "box",
};

async function collect(events: AsyncIterable<ProcessEvent>) {
  const collected: ProcessEvent[] = [];
  for await (const event of events) collected.push(event);
  return collected;
}

describe("Incus exec output", () => {
  it("ends on Incus's empty end frame instead of waiting for the socket to close", async () => {
    const fake = new FakeIncus(() => ({ stdout: "out", stderr: "err", code: 0 }));
    fake.instances.set("box", running());
    const events = await collect(providerFor(fake).execute(computer, { argv: ["true"] }, context));
    expect(events).toEqual([
      { type: "stdout", data: "out" },
      { type: "stderr", data: "err" },
      { type: "exit", code: 0 },
    ]);
    // Incus leaves the output streams open after the command ends; the client closes them.
    const exec = fake.execs[0]!;
    expect(exec.closed.has("1")).toBe(true);
    expect(exec.closed.has("2")).toBe(true);
  });
});
