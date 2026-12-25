import { MAX_RPC_RESPONSE_BYTES } from "@rakazo/core";
import type { File as ExpoFile } from "expo-file-system";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { downloadArtifactBytes } from "./artifact-bytes";

const files = vi.hoisted(() => new Map<string, Uint8Array>());
vi.mock("expo-file-system", () => {
  class File {
    uri: string;
    constructor(...parts: string[]) {
      this.uri = parts.join("/");
    }
    get parentDirectory() {
      return this.uri.slice(0, this.uri.lastIndexOf("/"));
    }
    get name() {
      return this.uri.split("/").at(-1)!;
    }
    get exists() {
      return files.has(this.uri);
    }
    create() {
      files.set(this.uri, new Uint8Array());
    }
    delete() {
      files.delete(this.uri);
    }
    open() {
      const chunks: Uint8Array[] = [];
      return {
        writeBytes: async (bytes: Uint8Array) => void chunks.push(bytes),
        close: () => files.set(this.uri, new Uint8Array(Buffer.concat(chunks))),
      };
    }
    // Like the device, a move points the source object at the destination.
    moveSync(destination: File) {
      files.set(destination.uri, files.get(this.uri)!);
      files.delete(this.uri);
      this.uri = destination.uri;
    }
  }
  return { File, FileMode: { WriteOnly: "w" } };
});
vi.mock("../api/api", () => ({
  httpError: (message: string, response: Response) =>
    Object.assign(new Error(message), { status: response.status }),
  requestError: (error: unknown, signal: AbortSignal) => (signal.aborted ? signal.reason : error),
}));

const { File } = await import("expo-file-system");
const context = {
  apiBase: "https://api.example.test",
  headers: { authorization: "Bearer fake-token", "x-rakazo-space-id": "space-1" },
};
const MIB = 1024 * 1024;
const assertCurrent = () => {};
let file: ExpoFile;

/** Replies with `chunks`, waiting `delayMs` before each; then stays open when `stalls`. */
function serve(
  chunks: Uint8Array[],
  { delayMs = 0, stalls = false, headers = {} as Record<string, string> } = {},
) {
  const fetched = vi.fn(async (_url: string, init: RequestInit) => {
    const pending = [...chunks];
    return new Response(
      new ReadableStream<Uint8Array>({
        async pull(controller) {
          const chunk = pending.shift();
          if (chunk) {
            if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
            if (!init.signal?.aborted) controller.enqueue(chunk);
          } else if (stalls) await new Promise(() => {});
          else controller.close();
        },
      }),
      { headers },
    );
  });
  vi.stubGlobal("fetch", fetched);
  return fetched;
}

beforeEach(() => {
  files.clear();
  file = new File("cache", "report.pdf");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("saves a file larger than an RPC response may be", async () => {
  const chunks = Array.from({ length: 20 }, (_, index) => new Uint8Array(MIB).fill(index));
  const fetched = serve(chunks);
  expect(
    await downloadArtifactBytes(context, "art/1", file, {
      assertCurrent,
      target: { botId: "bot-1" },
    }),
  ).toBe(true);
  const saved = files.get("cache/report.pdf")!;
  expect(saved.byteLength).toBeGreaterThan(MAX_RPC_RESPONSE_BYTES);
  expect(Buffer.compare(saved, Buffer.concat(chunks))).toBe(0);
  expect([...files.keys()]).toEqual(["cache/report.pdf"]);
  expect(fetched).toHaveBeenCalledWith(
    "https://api.example.test/api/artifacts/art%2F1?botId=bot-1",
    expect.objectContaining({ headers: expect.objectContaining(context.headers) }),
  );
});

it("keeps going past the timeout while bytes arrive, and stops once they do not", async () => {
  vi.useFakeTimers();
  const chunk = new Uint8Array([1]);
  serve([chunk, chunk, chunk], { delayMs: 100_000 });
  const slow = downloadArtifactBytes(context, "art-1", file, { assertCurrent });
  await vi.advanceTimersByTimeAsync(300_000);
  expect(await slow).toBe(true);

  files.set("cache/report.pdf", new Uint8Array([9]));
  serve([chunk], { stalls: true });
  const stalled = expect(
    downloadArtifactBytes(context, "art-1", file, { assertCurrent }),
  ).rejects.toThrow("Request timed out");
  await vi.advanceTimersByTimeAsync(120_000);
  await stalled;
  expect([...files]).toEqual([["cache/report.pdf", new Uint8Array([9])]]);
});

it("leaves no partial file when the screen closes", async () => {
  const fetched = serve([new Uint8Array([1])], { stalls: true });
  const screen = new AbortController();
  const pending = downloadArtifactBytes(context, "art-1", file, {
    assertCurrent,
    signal: screen.signal,
  });
  await vi.waitFor(() => expect(files.size).toBe(1));
  screen.abort(new Error("closed"));
  await expect(pending).rejects.toThrow("closed");
  expect(files.size).toBe(0);
  expect(fetched.mock.calls[0]![1].signal?.aborted).toBe(true);
});

it("reports a missing route to the caller and any other failure as an error", async () => {
  vi.stubGlobal("fetch", async () => new Response("Not found", { status: 404 }));
  expect(await downloadArtifactBytes(context, "art-1", file, { assertCurrent })).toBe(false);
  vi.stubGlobal("fetch", async () => Response.json({ error: "Unauthorized" }, { status: 401 }));
  await expect(
    downloadArtifactBytes(context, "art-1", file, { assertCurrent }),
  ).rejects.toMatchObject({
    status: 401,
  });
  expect(files.size).toBe(0);
});

it("keeps the saved file when a download ends short of its declared size", async () => {
  const saved = new Uint8Array([9]);
  files.set("cache/report.pdf", saved);
  serve([new Uint8Array(2)], { headers: { "content-length": "3" } });
  await expect(downloadArtifactBytes(context, "art-1", file, { assertCurrent })).rejects.toThrow();
  vi.stubGlobal("fetch", async () => new Response(null, { headers: { "content-length": "3" } }));
  await expect(downloadArtifactBytes(context, "art-1", file, { assertCurrent })).rejects.toThrow();
  expect([...files]).toEqual([["cache/report.pdf", saved]]);
});

it("accepts a compressed reply, whose declared size is not the file's", async () => {
  serve([new Uint8Array(5)], { headers: { "content-length": "3", "content-encoding": "gzip" } });
  expect(await downloadArtifactBytes(context, "art-1", file, { assertCurrent })).toBe(true);
});

it("stops and saves nothing once the session it started in has changed", async () => {
  const fetched = serve([new Uint8Array([1]), new Uint8Array([2])], { stalls: true });
  const changedAfterFirstChunk = vi
    .fn()
    .mockImplementationOnce(() => {})
    .mockImplementation(() => {
      throw new Error("Session changed");
    });
  await expect(
    downloadArtifactBytes(context, "art-1", file, { assertCurrent: changedAfterFirstChunk }),
  ).rejects.toThrow("Session changed");
  expect(files.size).toBe(0);
  expect(fetched.mock.calls[0]![1].signal?.aborted).toBe(true);
});

it("cancels and unlocks the response body stream on abort and unlocks on completion", async () => {
  const onCancel = vi.fn();
  const abortedBody = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new Uint8Array([1]));
    },
    cancel: onCancel,
  });
  vi.stubGlobal("fetch", async () => new Response(abortedBody));
  const stopAfterFirst = vi.fn().mockImplementation(() => {
    throw new Error("aborted mid-stream");
  });
  await expect(
    downloadArtifactBytes(context, "art-1", file, { assertCurrent: stopAfterFirst }),
  ).rejects.toThrow("aborted mid-stream");
  expect(onCancel).toHaveBeenCalledTimes(1);
  expect(abortedBody.locked).toBe(false);

  const onNormalCancel = vi.fn();
  const completedBody = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]));
      controller.close();
    },
    cancel: onNormalCancel,
  });
  vi.stubGlobal("fetch", async () => new Response(completedBody));
  expect(await downloadArtifactBytes(context, "art-1", file, { assertCurrent })).toBe(true);
  expect(onNormalCancel).not.toHaveBeenCalled();
  expect(completedBody.locked).toBe(false);
});
