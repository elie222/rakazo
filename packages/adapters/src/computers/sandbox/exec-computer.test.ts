import type { AdapterContext, ComputerRef } from "@rakazo/adapter-kit";
import { SandboxFileTooLargeError } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import type { RawExec, RawExecEvent } from "./exec-computer.js";
import { ExecComputer, encodeTarEntry, RawExecChannel, TarReader } from "./exec-computer.js";

describe("reading a file with a size limit", () => {
  it("refuses a file that grew past the limit after its size was checked, by type", async () => {
    const exec: RawExec = async function* (_computer, command) {
      // The timeout wrapper's words come first; the tool and its arguments follow.
      const tool = command.includes("stat") ? "stat" : "cat";
      yield { type: "stdout", data: Buffer.from(tool === "stat" ? "4" : "x".repeat(64)) };
      yield { type: "exit", code: 0 };
    };
    const computer = new ExecComputer(exec, "test");
    const context = { signal: new AbortController().signal } as AdapterContext;
    const read = computer.readFile({ id: "computer-1" } as ComputerRef, "notes.txt", context, {
      maxBytes: 8,
    });
    await expect(read).rejects.toBeInstanceOf(SandboxFileTooLargeError);
    await expect(read).rejects.toMatchObject({ maxBytes: 8 });
  });

  it("reports a read that only wrote diagnostics as a failed read, not an oversized file", async () => {
    const exec: RawExec = async function* (_computer, command) {
      const stat = command.includes("stat");
      yield stat
        ? { type: "stdout", data: Buffer.from("4") }
        : { type: "stderr", data: Buffer.from("cat: notes.txt: Permission denied ".repeat(4)) };
      yield { type: "exit", code: stat ? 0 : 1 };
    };
    const computer = new ExecComputer(exec, "test");
    const context = { signal: new AbortController().signal } as AdapterContext;
    const read = computer.readFile({ id: "computer-1" } as ComputerRef, "notes.txt", context, {
      maxBytes: 8,
    });
    await expect(read).rejects.not.toBeInstanceOf(SandboxFileTooLargeError);
    await expect(read).rejects.toThrow("command output is too large");
  });
});

describe("workspace archive packets", () => {
  it("reads a large file without repeatedly copying its accumulated bytes", () => {
    const content = Buffer.alloc(8 * 1024 * 1024, 173);
    const archive = Buffer.concat([
      ...encodeTarEntry("large.bin", content, false),
      ...encodeTarEntry("next.txt", Buffer.from("next"), true),
      Buffer.alloc(1024),
    ]);
    const concat = Buffer.concat;
    let copiedBytes = 0;
    const spy = vi.spyOn(Buffer, "concat").mockImplementation((chunks, length) => {
      copiedBytes += chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
      return concat(chunks, length);
    });
    try {
      const reader = new TarReader(content.length);
      const files = [];
      for (let offset = 0; offset < archive.length; offset += 16381) {
        files.push(...reader.push(archive.subarray(offset, offset + 16381)));
      }
      reader.finish();
      expect(files.map((file) => file.path)).toEqual(["large.bin", "next.txt"]);
      expect(Buffer.compare(Buffer.from(files[0]!.content), content)).toBe(0);
      expect(Buffer.from(files[1]!.content).toString()).toBe("next");
      expect(files[1]!.executable).toBe(true);
      expect(copiedBytes).toBeLessThanOrEqual(archive.length * 2);
    } finally {
      spy.mockRestore();
    }
  });

  it("handles split headers, long paths, empty files and padding", () => {
    const name = `${"directory/".repeat(15)}file.txt`;
    const archive = Buffer.concat([
      ...encodeTarEntry("empty", Buffer.alloc(0), false),
      ...encodeTarEntry(name, Buffer.from("abc"), false),
      Buffer.alloc(1024),
    ]);
    const reader = new TarReader(10);
    const files = [];
    for (const byte of archive) files.push(...reader.push(Buffer.from([byte])));
    reader.finish();
    expect(files.map((file) => file.path)).toEqual(["empty", name]);
    expect(files[0]!.content.length).toBe(0);
    expect(Buffer.from(files[1]!.content).toString()).toBe("abc");
  });

  it("rejects truncated bodies and oversized files", () => {
    const archive = Buffer.concat([...encodeTarEntry("file", Buffer.from("abc"), false)]);
    const reader = new TarReader(3);
    reader.push(archive.subarray(0, 513));
    expect(() => reader.finish()).toThrow("ended inside a file");
    expect(() => new TarReader(2).push(archive)).toThrow("exceeds");
  });
});

const STDOUT_BOUND_BYTES = 8 * 1024 * 1024;
const STDOUT_CHUNK_BYTES = 1024 * 1024;

function stdoutChunk(byte: number): Buffer {
  return Buffer.alloc(STDOUT_CHUNK_BYTES, byte);
}

async function collect(channel: RawExecChannel): Promise<RawExecEvent[]> {
  const events: RawExecEvent[] = [];
  for await (const event of channel.drain()) events.push(event);
  return events;
}

describe("raw exec backpressure", () => {
  it("pauses at 8 MiB of stdout and still delivers stderr and exit", async () => {
    const pressure: boolean[] = [];
    const channel = new RawExecChannel(
      new AbortController().signal,
      60_000,
      () => {},
      (paused) => pressure.push(paused),
    );
    for (let index = 0; index < 8; index += 1) {
      channel.push({ type: "stdout", data: stdoutChunk(index) });
    }
    expect(channel.queuedStdoutBytes).toBe(STDOUT_BOUND_BYTES);
    expect(channel.stdoutPaused).toBe(true);
    expect(pressure).toEqual([true]);
    channel.push({ type: "stdout", data: stdoutChunk(8) });
    expect(channel.queuedStdoutBytes).toBe(STDOUT_BOUND_BYTES + STDOUT_CHUNK_BYTES);
    expect(pressure).toEqual([true]);
    channel.push({ type: "stderr", data: Buffer.from("warn") });
    channel.finish(9);
    const events = await collect(channel);
    expect(events.filter((event) => event.type === "stdout")).toHaveLength(9);
    expect(events.at(-2)).toEqual({ type: "stderr", data: Buffer.from("warn") });
    expect(events.at(-1)).toEqual({ type: "exit", code: 9 });
    expect(channel.queuedStdoutBytes).toBe(0);
    expect(channel.stdoutPaused).toBe(false);
    expect(pressure).toEqual([true, false]);
  });

  it("releases queued stdout when the reader stops", async () => {
    const channel = new RawExecChannel(new AbortController().signal, 60_000);
    channel.push({ type: "stdout", data: stdoutChunk(1) });
    channel.push({ type: "stdout", data: stdoutChunk(2) });
    const iterator = channel.drain()[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.value).toMatchObject({ type: "stdout" });
    expect(channel.queuedStdoutBytes).toBe(STDOUT_CHUNK_BYTES);
    await iterator.return?.();
    channel.close();
    expect(channel.queuedStdoutBytes).toBe(0);
    expect(await collect(channel)).toEqual([]);
  });

  it("aborts while stdout is paused and drops the queued bytes", async () => {
    const controller = new AbortController();
    let tornDown = false;
    const pressure: boolean[] = [];
    const channel = new RawExecChannel(
      controller.signal,
      60_000,
      () => {
        tornDown = true;
      },
      (paused) => pressure.push(paused),
    );
    for (let index = 0; index < 8; index += 1) {
      channel.push({ type: "stdout", data: stdoutChunk(index) });
    }
    expect(channel.stdoutPaused).toBe(true);
    controller.abort();
    expect(tornDown).toBe(true);
    expect(channel.queuedStdoutBytes).toBe(0);
    expect(channel.stdoutPaused).toBe(false);
    expect(await collect(channel)).toEqual([
      { type: "stderr", data: Buffer.from("command aborted\n") },
      { type: "exit", code: 130 },
    ]);
    expect(pressure).toEqual([true, false]);
  });

  it("times out while stdout is paused and drops the queued bytes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let tornDown = false;
      const channel = new RawExecChannel(new AbortController().signal, 1_000, () => {
        tornDown = true;
      });
      for (let index = 0; index < 8; index += 1) {
        channel.push({ type: "stdout", data: stdoutChunk(index) });
      }
      expect(channel.queuedStdoutBytes).toBe(STDOUT_BOUND_BYTES);
      await vi.advanceTimersByTimeAsync(11_000);
      expect(tornDown).toBe(true);
      expect(channel.queuedStdoutBytes).toBe(0);
      expect(await collect(channel)).toEqual([
        { type: "stderr", data: Buffer.from("command timed out after 1000 ms\n") },
        { type: "exit", code: 124 },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not invoke onStop after finish or more than once", async () => {
    const controller = new AbortController();
    const onStop = vi.fn();
    const channel = new RawExecChannel(controller.signal, 5_000, onStop);
    channel.finish(0);
    controller.abort();
    expect(onStop).not.toHaveBeenCalled();

    const controller2 = new AbortController();
    const onStop2 = vi.fn();
    const channel2 = new RawExecChannel(controller2.signal, 5_000, onStop2);
    channel2.stop(124, "timed out\n");
    controller2.abort();
    expect(onStop2).toHaveBeenCalledTimes(1);
    channel.close();
    channel2.close();
  });
});
