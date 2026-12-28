import { PassThrough } from "node:stream";
import { deferred } from "@rakazo/core/test-async";
import { expect, it } from "vitest";
import type { Host } from "./protocol.js";
import { serveHost } from "./protocol.js";

const origin = "http://127.0.0.1:45173";
const account = { email: "reader@example.test", password: "example-only", name: "Téa" };

it("caps private frames and rejects injected options without touching the stack", async () => {
  for (const line of [
    '{"id":1,"command":"start","origin":"https://example.test"}\n',
    '{"id":1,"command":"start","stackDir":"/other"}\n',
    '{"id":1,"command":"start"}',
    `${" ".repeat(16 * 1024 + 1)}{"id":1,"command":"start"}\n`,
  ]) {
    const pipe = new PassThrough();
    let touched = false;
    pipe.end(line);
    await serveHost(
      pipe,
      () => {
        touched = true;
      },
      async () => {
        touched = true;
        return null;
      },
    );
    expect(touched).toBe(false);
  }
});

it("handles split UTF-8, reports only approved fields and never replays an ID", async () => {
  const pipe = new PassThrough();
  const answers: string[] = [];
  const registrations: unknown[] = [];
  let stops = 0;
  const host: Host = {
    async start() {
      return origin;
    },
    async registration(value) {
      if (!value) return "open";
      registrations.push(value);
      throw new Error(value.password);
    },
    async stop() {
      stops++;
    },
  };
  const send = `${JSON.stringify({ id: 2, command: "signup", ...account })}\n`;
  const done = serveHost(
    pipe,
    (line) => {
      answers.push(line);
      setImmediate(() => {
        if (answers.length === 1) {
          const data = Buffer.from(send);
          const index = data.indexOf("é") + 1;
          pipe.write(data.subarray(0, index));
          setImmediate(() => pipe.write(data.subarray(index)));
        } else pipe.end(send);
      });
    },
    async () => host,
  );
  pipe.write('{"id":1,"command":"start"}\n');
  await done;
  expect(answers.map((line) => JSON.parse(line))).toEqual([
    { id: 1, status: "ready", origin, registrationOpen: true },
    { id: 2, status: "failed" },
  ]);
  expect(registrations).toEqual([account]);
  expect(stops).toBe(1);
});

it.each(["stop", "eof"])(
  "interrupts a pending start on %s before reporting teardown",
  async (mode) => {
    const pipe = new PassThrough();
    const began = deferred<void>();
    const interrupted = deferred<void>();
    const output: string[] = [];
    const done = serveHost(
      pipe,
      (line) => output.push(line),
      async () => ({
        async start() {
          began.resolve();
          await interrupted.promise;
          return origin;
        },
        async registration() {
          throw new Error("already stopped");
        },
        async stop() {
          interrupted.resolve();
        },
      }),
    );
    pipe.write('{"id":1,"command":"start"}\n');
    await began.promise;
    pipe.end(mode === "stop" ? '{"id":2,"command":"stop"}\n' : "");
    await done;
    expect(output.map((line) => JSON.parse(line))).toEqual(
      mode === "stop" ? [{ id: 2, status: "stopped" }] : [],
    );
  },
);
