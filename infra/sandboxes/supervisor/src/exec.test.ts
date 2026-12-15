import { Readable } from "node:stream";
import type Docker from "dockerode";
import { expect, it } from "vitest";
import { runContainerCommand } from "./exec.js";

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
