import { Duplex, Readable } from "node:stream";
import { deferred } from "@rakazo/core/test-async";
import type Docker from "dockerode";
import { expect, it } from "vitest";
import { runContainerCommand, runFileHelper, writeContainerFile } from "./exec.js";

function frame(type: number, payload: string | Buffer) {
  const bytes = Buffer.from(payload);
  const header = Buffer.alloc(8);
  header[0] = type;
  header.writeUInt32BE(bytes.length, 4);
  return Buffer.concat([header, bytes]);
}

function computer(frames: Iterable<Buffer>) {
  return {
    exec: async () => ({
      start: async () => Readable.from(frames),
      inspect: async () => ({ ExitCode: 0 }),
    }),
  } as unknown as Docker.Container;
}

it("streams every frame but returns only the head and tail of large output", async () => {
  const bulk = "界".repeat(16 * 1024);
  function* frames() {
    for (const type of [1, 2]) yield frame(type, "start ☃\n");
    for (let i = 0; i < 64; i++) {
      for (const type of [1, 2]) yield frame(type, bulk);
    }
    for (const type of [1, 2]) yield frame(type, "\nend ☃");
  }
  const lengths = { stdout: 0, stderr: 0 };
  const result = await runContainerCommand(computer(frames()), ["test"], {
    onOutput: ({ stream, data }) => {
      lengths[stream] += Buffer.byteLength(data);
    },
  });
  const bytes = Buffer.byteLength(`start ☃\n${bulk.repeat(64)}\nend ☃`);
  expect(lengths).toEqual({ stdout: bytes, stderr: bytes });
  for (const output of [result.stdout, result.stderr]) {
    expect(Buffer.byteLength(output)).toBeLessThanOrEqual(1024 * 1024);
    expect(output).toMatch(/^start ☃\n.*\n\[\.\.\. output omitted \.\.\.\]\n.*\nend ☃$/s);
  }
});

it("keeps small streamed results byte-for-byte, including split UTF-8 characters", async () => {
  const stdout = Buffer.from("snowman ☃\n");
  const stderr = frame(2, "warning\r\n");
  const seen: string[] = [];
  const result = await runContainerCommand(
    computer([frame(1, stdout.subarray(0, -2)), frame(1, stdout.subarray(-2)), stderr]),
    ["test"],
    {
      onOutput: ({ data }) => {
        seen.push(data);
      },
    },
  );
  expect(seen).toEqual(["snowman ", "☃\n", "warning\r\n"]);
  expect(result).toEqual({ stdout: "snowman ☃\n", stderr: "warning\r\n", code: 0 });
});

it("retains complete large output for non-streaming callers", async () => {
  const screenshot = `IMAGE ${"AQID".repeat(512 * 1024)}\n`;
  const result = await runContainerCommand(computer([frame(1, screenshot)]), ["test"]);
  expect(result.stdout).toBe(screenshot);
});

it("stops reading as soon as combined Docker output exceeds the budget", async () => {
  const first = frame(1, "ok");
  const second = frame(2, "☃");
  const stream = new Readable({ read() {} });
  const container = {
    exec: async () => ({ start: async () => stream }),
    stats: async () => ({}),
  } as unknown as Docker.Container;
  const result = runContainerCommand(container, ["test"], {
    maxOutputBytes: first.length + second.length - 1,
  });
  stream.push(first);
  stream.push(second);
  await expect(result).rejects.toThrow("exceeds the byte limit");
  expect(stream.destroyed).toBe(true);
});

it("closes a waiting file helper when the request is cancelled", async () => {
  const controller = new AbortController();
  const stream = new Readable({
    read() {
      controller.abort();
    },
  });
  const container = {
    exec: async () => ({ start: async () => stream }),
    stats: async () => ({}),
  } as unknown as Docker.Container;
  await expect(runFileHelper(container, "pass", [], controller.signal)).rejects.toMatchObject({
    name: "AbortError",
  });
  expect(stream.destroyed).toBe(true);
});

it("finishes binary file input before reading the helper result", async () => {
  const input: Buffer[] = [];
  const stream = new Duplex({
    read() {},
    write(chunk, _encoding, done) {
      input.push(chunk);
      done();
    },
    final(done) {
      this.push(null);
      done();
    },
  });
  const container = {
    exec: async () => ({ start: async () => stream, inspect: async () => ({ ExitCode: 0 }) }),
  } as unknown as Docker.Container;
  const bytes = Buffer.from([0, 255, 42]);
  await writeContainerFile(container, "/home/rakazo/file", bytes, new AbortController().signal);
  expect(Buffer.concat(input)).toEqual(bytes);
});

it.each(["exec", "start", "inspect"])(
  "cancels a file request stalled in Docker %s",
  async (stage) => {
    const controller = new AbortController();
    const pending = deferred<void>();
    const reached = deferred<void>();
    const stream = Readable.from([]);
    const wait = async (name: string) => {
      if (name === stage) {
        reached.resolve();
        await pending.promise;
      }
    };
    const container = {
      exec: async () => {
        await wait("exec");
        return {
          start: async () => {
            await wait("start");
            return stream;
          },
          inspect: async () => {
            await wait("inspect");
            return { ExitCode: 0 };
          },
        };
      },
      stats: async () => ({}),
    } as unknown as Docker.Container;
    const result = runFileHelper(container, "pass", [], controller.signal);
    await reached.promise;
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
    pending.resolve();
    if (stage === "start") {
      await new Promise<void>((resolve) => stream.once("close", resolve));
      expect(stream.destroyed).toBe(true);
    }
  },
);
