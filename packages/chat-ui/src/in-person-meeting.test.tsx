// @vitest-environment jsdom
import type { Recording, RecordingStore } from "@rakazo/core";
import { ClientError } from "@rakazo/core";
import { deferred, flush } from "@rakazo/core/test-async";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MeetingBot, MeetingDevice } from "./in-person-meeting";
import { useInPersonMeeting } from "./in-person-meeting";

const bot = {
  id: "notes",
  spaceId: "space",
  name: "Notes",
  threadId: "original",
  conversationMode: "private",
} as const;
const second = 48_000;
function fixture() {
  const blocks: Uint8Array[] = [];
  const captions = new Map<number, string>();
  const records: Recording[] = [];
  const storage: RecordingStore = {
    list: async () => [...records],
    create: async (r) => {
      records.push(r);
    },
    append: async (_, i, data) => {
      blocks[i] = data;
    },
    sizes: async () => blocks.map((data) => data.length),
    read: async (_, i) => blocks[i]!,
    text: async (_, i) => captions.get(i),
    saveText: async (_, i, text) => {
      captions.set(i, text);
    },
    remove: vi.fn(),
  };
  let push: (pcm: Uint8Array) => void;
  const send = vi.fn();
  const transcribe = vi.fn<MeetingDevice["transcribe"]>();
  const device: MeetingDevice = {
    open: async () => storage,
    capture: async (_, recording) => {
      push = (pcm) => recording.push(pcm);
    },
    transcribe,
    download: vi.fn(),
  };
  let meeting: ReturnType<typeof useInPersonMeeting>;
  function Screen({ target }: { target?: MeetingBot }) {
    meeting = useInPersonMeeting(target, device, send);
    return null;
  }
  return {
    blocks,
    device,
    storage,
    send,
    transcribe,
    get meeting() {
      return meeting;
    },
    async mount(target: MeetingBot | null = bot) {
      await act(async () => root.render(<Screen target={target ?? undefined} />));
    },
    async speak(length: number, value = 24) {
      await act(async () => {
        push(new Uint8Array(length).fill(value));
        await flush();
      });
    },
  };
}
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

it("saves through a stalled request, reopens offline and retries only missing speech", async () => {
  const f = fixture();
  const stalled = deferred<string>();
  f.transcribe.mockResolvedValueOnce("First").mockReturnValueOnce(stalled.promise);
  await f.mount();
  await act(() => f.meeting.open());
  await f.speak(20 * second);
  expect(f.meeting.text).toBe("First");
  await f.speak(3 * second + 2400);
  expect(f.meeting.savedMs).toBe(23_000);
  await act(async () => {
    f.meeting.stop(true);
    stalled.reject(new Error("offline"));
    await flush();
  });
  expect(f.meeting.savedMs).toBe(23_050);
  expect(f.meeting.needsRetry).toBe(true);
  expect(f.send).not.toHaveBeenCalled();
  await act(async () => root.render(null));
  await f.mount();
  const saved = f.meeting.records[0]!;
  await act(() => f.meeting.open(saved));
  expect(f.meeting.text).toBe("First");
  expect(f.transcribe).toHaveBeenCalledTimes(2);
  f.transcribe.mockResolvedValueOnce("second").mockResolvedValueOnce("last");
  await act(async () => {
    await f.meeting.retry();
  });
  expect(f.transcribe.mock.calls.map(([wav]) => wav.length - 44)).toEqual([
    10 * second,
    10 * second,
    10 * second,
    3 * second + 2400,
  ]);
  expect(f.send).not.toHaveBeenCalled();
  f.meeting.submit();
  expect(f.send).toHaveBeenCalledExactlyOnceWith({
    botId: bot.id,
    expectedThreadId: bot.threadId,
    clientNonce: saved.id,
    text: "First second last",
  });
});

it("waits for the last caption before sending once and keeps the audio", async () => {
  const f = fixture();
  const pending = deferred<string>();
  f.transcribe.mockReturnValueOnce(pending.promise).mockResolvedValueOnce("tail");
  await f.mount();
  await act(() => f.meeting.open());
  await f.speak(10 * second + 120);
  await act(async () => {
    f.meeting.stop(true);
    await flush();
  });
  expect(f.send).not.toHaveBeenCalled();
  expect(f.meeting.active).toBe(true);
  expect(f.meeting.phase).toBe("saving");
  await act(async () => {
    pending.resolve("start");
    await flush();
  });
  expect(f.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: "start tail" }));
  expect(f.blocks[10]?.length).toBe(120);
  expect(f.storage.remove).not.toHaveBeenCalled();
});

it("stops on a failed disk write and never reports the unsaved time or sends partial text", async () => {
  const f = fixture();
  await f.mount();
  await act(() => f.meeting.open());
  await f.speak(second);
  f.storage.append = async () => {
    throw new Error("full");
  };
  await f.speak(2 * second);
  expect(f.meeting.savedMs).toBe(1000);
  expect(f.meeting.storageFailed).toBe(true);
  expect(f.meeting.active).toBe(false);
  f.meeting.submit();
  expect(f.send).not.toHaveBeenCalled();
});

it("preserves silent audio but warns and does not ask the model to invent speech", async () => {
  const f = fixture();
  await f.mount();
  await act(() => f.meeting.open());
  await f.speak(second * 10, 0);
  expect(f.meeting.quiet).toBe(true);
  expect(f.meeting.savedMs).toBe(10000);
  expect(f.transcribe).not.toHaveBeenCalled();
  await f.speak(second);
  expect(f.meeting.quiet).toBe(false);
});

it("reconciles missed background events and waits for native audio to flush before sending", async () => {
  const f = fixture();
  const stop = deferred<void>();
  f.device.capture = async (_, recording) => {
    recording.attachNative(async () => {
      await stop.promise;
      f.blocks.push(new Uint8Array(2400).fill(1));
    });
    for (let i = 0; i < 11; i++) f.blocks.push(new Uint8Array(second).fill(1));
    recording.nativeBlock(9);
  };
  f.transcribe.mockResolvedValueOnce("First").mockResolvedValueOnce("Last");
  await f.mount();
  await act(() => f.meeting.open());
  expect(f.meeting.savedMs).toBe(10000);
  await act(async () => f.meeting.stop(true));
  expect(f.send).not.toHaveBeenCalled();
  await act(async () => stop.resolve());
  expect(f.meeting.savedMs).toBe(11050);
  expect(f.transcribe.mock.calls[1]?.[0]).toHaveLength(44 + second + 2400);
  expect(f.send).toHaveBeenCalledWith(expect.objectContaining({ text: "First Last" }));
});

it("keeps the confirmed background audio exportable if the final native write fails", async () => {
  const f = fixture();
  f.device.capture = async (_, recording) => {
    f.blocks.push(new Uint8Array(second).fill(1));
    recording.attachNative(async () => {
      throw new Error("Storage full");
    });
  };
  await f.mount();
  await act(() => f.meeting.open());
  await act(async () => f.meeting.stop(true));
  expect(f.meeting.storageFailed).toBe(true);
  expect(f.meeting.savedMs).toBe(1000);
  expect(f.meeting.complete).toBe(false);
  expect(f.send).not.toHaveBeenCalled();
});

it("keeps a recording out of a replacement chat and allows local management without a bot", async () => {
  const f = fixture();
  f.transcribe.mockResolvedValue("Private discussion");
  await f.mount();
  await act(() => f.meeting.open());
  await f.speak(second);
  await f.mount({ ...bot, threadId: "shared", conversationMode: "shared" });
  await act(async () => f.meeting.stop(true));
  expect(f.send).not.toHaveBeenCalled();
  expect(f.meeting.records).toHaveLength(0);
  await act(async () => f.meeting.back());
  await f.mount(null);
  expect(f.meeting.records).toHaveLength(1);
  await act(() => f.meeting.open(f.meeting.records[0]));
  f.meeting.submit();
  await act(async () => {
    await f.meeting.retry();
    await f.meeting.download();
    await f.meeting.back(true);
  });
  expect(f.transcribe).toHaveBeenCalledOnce();
  expect(f.send).not.toHaveBeenCalled();
  expect(f.device.download).toHaveBeenCalledOnce();
  expect(f.storage.remove).toHaveBeenCalledOnce();
});

it("refuses to recover or delete another tab's unfinished recording", async () => {
  const f = fixture();
  const release = vi.fn();
  f.storage.claim = async () => release;
  await f.mount();
  await act(() => f.meeting.open());
  await f.speak(second);
  await act(async () => f.meeting.stop());
  await act(async () => f.meeting.back());
  expect(release).toHaveBeenCalledOnce();
  f.storage.claim = async () => {
    throw new ClientError("CONFLICT", "Recording in use");
  };
  await act(() => f.meeting.open(f.meeting.records[0]));
  expect(f.meeting.problem).toBe("locked");
  expect(f.meeting.phase).toBe("ready");
  await act(async () => f.meeting.back(true));
  expect(f.storage.remove).not.toHaveBeenCalled();
});

it("distinguishes microphone contention from denied permission", async () => {
  const f = fixture();
  f.device.capture = async () => {
    throw new ClientError("CONFLICT", "Microphone in use", "MICROPHONE_BUSY");
  };
  await f.mount();
  await act(() => f.meeting.open());
  expect(f.meeting.problem).toBe("busy");
});

it("quotes a spoken stop command without changing the saved transcript", async () => {
  const f = fixture();
  f.transcribe.mockResolvedValueOnce("Stop now!");
  await f.mount();
  await act(() => f.meeting.open());
  await f.speak(second);
  await act(async () => {
    f.meeting.stop(true);
    await flush();
  });
  expect(f.meeting.text).toBe("Stop now!");
  expect(f.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: "> Stop now!" }));
});
