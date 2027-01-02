import { encodeTerminalInput, encodeTerminalResize } from "@rakazo/contracts";
import { expect, it, vi } from "vitest";
import { terminalInput } from "./clusterbase-control.js";

async function* chunks(...buffers: Buffer[]) {
  yield* buffers;
}

it("handles fragmented and coalesced terminal frames in order", async () => {
  const resize = vi.fn();
  const write = vi.fn();
  const frames = Buffer.concat([encodeTerminalResize(100, 25), encodeTerminalInput("abc")]);
  await terminalInput(
    chunks(frames.subarray(0, 2), frames.subarray(2, -2), frames.subarray(-2)),
    { resize, write },
    new AbortController().signal,
  );
  expect(resize).toHaveBeenCalledWith({ cols: 100, rows: 25 });
  expect(write).toHaveBeenCalledWith(Buffer.from("abc"));
  expect(resize).toHaveBeenCalledBefore(write);
});

it("rejects invalid terminal frames before buffering the payload", async () => {
  const terminal = { resize: vi.fn(), write: vi.fn() };
  for (const header of [
    [1, 0, 0, 0, 3],
    [2, 0, 0, 0, 0],
    [0, 0, 16, 0, 1],
  ]) {
    await expect(
      terminalInput(chunks(Buffer.from(header)), terminal, new AbortController().signal),
    ).rejects.toThrow("Invalid terminal frame");
  }
  expect(terminal.write).not.toHaveBeenCalled();
  expect(terminal.resize).not.toHaveBeenCalled();
});

it("stops a large paste at the first cancelled SDK write", async () => {
  const controller = new AbortController();
  const write = vi.fn(async () => controller.abort());
  const paste = Buffer.from(encodeTerminalInput("x".repeat(65_536)));
  await expect(
    terminalInput(chunks(paste), { write, resize: vi.fn() }, controller.signal),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(write).toHaveBeenCalledExactlyOnceWith(paste.subarray(5, 5 + 32_768));
});
