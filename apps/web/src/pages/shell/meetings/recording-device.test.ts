import { LocalRecording, newRecording } from "@rakazo/core";
import { deferred, flush } from "@rakazo/core/test-async";
import { expect, it, vi } from "vitest";
import { browserMeetingDevice } from "./recording-device";

it("waits for each audio write and aborts an incomplete export", async () => {
  const header = deferred();
  const write = vi.fn().mockReturnValueOnce(header.promise);
  const abort = vi.fn();
  const close = vi.fn();
  const file = { createWritable: async () => ({ write, abort, close }) };
  vi.stubGlobal("window", { showSaveFilePicker: async () => file });
  try {
    const read = vi.fn(async () => new Uint8Array(2));
    const saved = new LocalRecording(
      newRecording({ id: "notes", name: "Notes", spaceId: "space", threadId: "chat" }),
      { sizes: async () => [2, 4], text: async () => undefined, read } as never,
      vi.fn(),
      vi.fn(),
    );
    await saved.recover();
    const result = browserMeetingDevice("owner").download(saved);
    await flush();
    expect(write).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
    header.resolve();
    await expect(result).rejects.toThrow("Incomplete recording");
    expect(abort).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("stops tracks and closes the AudioContext when audio startup fails", async () => {
  const controller = new AbortController();
  const stop = vi.fn();
  const close = vi.fn(async () => undefined);
  const track = { stop, onended: null as (() => void) | null };
  vi.stubGlobal("navigator", {
    locks: {
      request: (_name: string, _opts: unknown, callback: (lock: object) => Promise<void>) =>
        Promise.resolve(callback({})),
    },
    mediaDevices: {
      getUserMedia: async () => ({ getTracks: () => [track] }),
    },
  });
  vi.stubGlobal(
    "AudioContext",
    class {
      destination = {};
      createMediaStreamSource = () => ({ connect: vi.fn() });
      createScriptProcessor = () => ({ connect: vi.fn(), onaudioprocess: null });
      resume = () => Promise.reject(new Error("AudioContext resume failed"));
      close = close;
    },
  );
  try {
    await expect(
      browserMeetingDevice("owner").capture(controller.signal, { push: vi.fn() } as never, vi.fn()),
    ).rejects.toThrow("AudioContext resume failed");
    expect(stop).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    controller.abort();
    expect(stop).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  } finally {
    controller.abort();
    vi.unstubAllGlobals();
  }
});
