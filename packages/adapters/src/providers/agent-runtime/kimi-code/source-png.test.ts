import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";
import { expect, it, vi } from "vitest";
import { MAX_ACP_TEXT_BYTES, MAX_PNG_BYTES } from "./acp-text.js";
import { prepareSourcePng } from "./source-png.js";

const small = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

function pngWithAncillaryChunk(typeAndData: Buffer) {
  const length = Buffer.alloc(4);
  const checksum = Buffer.alloc(4);
  length.writeUInt32BE(typeAndData.length - 4);
  checksum.writeUInt32BE(crc32(typeAndData));
  return Buffer.concat([
    small.subarray(0, -12),
    length,
    typeAndData,
    checksum,
    small.subarray(-12),
  ]);
}

function oversizedPng() {
  // A valid 1×1 PNG plus a checksummed ancillary text chunk, not arbitrary padding.
  return pngWithAncillaryChunk(
    Buffer.concat([Buffer.from("tEXtComment\0"), Buffer.alloc(MAX_PNG_BYTES, "x")]),
  );
}

const image = {
  kind: "image",
  imageHandling: "confirm",
  artifactId: "asset-1",
  name: "picture.png",
  mimeType: "image/png",
};

function fixture(
  bytes = small,
  blocks: unknown = [{ kind: "text", text: "What is shown?" }, image],
) {
  const input = {
    cwd: "/work",
    prompt: "This caller-supplied text is not part of the source.",
    sourceMessageId: "source-1",
    source: { id: "source-1", blocks },
    hasSteeringAttachments: false,
    signal: new AbortController().signal,
    modelImageCapability: "supported" as const,
  };
  const storage = {
    findOwnedArtifact: vi.fn(async (id: string) => ({
      id,
      size: bytes.length,
      mimeType: "image/png",
      storageKey: id,
      hash: createHash("sha256").update(bytes).digest("hex"),
    })),
    read: vi.fn(async (key: string, _options: { maxBytes: number; signal: AbortSignal }) => {
      if (key === "missing") throw new Error("Unreadable fixture");
      return bytes;
    }),
  };
  const launch = vi.fn();
  return {
    input,
    storage,
    launch,
    async run() {
      const result = await prepareSourcePng(input, storage);
      if (result.ok) launch();
      return result;
    },
  };
}

it("refuses two originally confirmed images before an unreadable second image can be dropped", async () => {
  const f = fixture(small, [image, { ...image, artifactId: "missing" }]);
  await expect(f.run()).resolves.toEqual({ ok: false, reason: "unsupported-source-image" });
  expect(f.storage.findOwnedArtifact).not.toHaveBeenCalled();
  expect(f.storage.read).not.toHaveBeenCalled();
  expect(f.launch).not.toHaveBeenCalled();
});

it("refuses an original PNG above the native ceiling before reading it", async () => {
  const bytes = oversizedPng();
  expect(bytes.length).toBeGreaterThan(MAX_PNG_BYTES);
  expect(bytes.length).toBeLessThan((5 * 1024 * 1024 * 3) / 4);
  const f = fixture(bytes);
  await expect(f.run()).resolves.toMatchObject({ ok: false });
  expect(f.storage.read).not.toHaveBeenCalled();
  expect(f.launch).not.toHaveBeenCalled();
});

it("passes the exact single confirmed source PNG into the ACP prompt", async () => {
  const f = fixture();
  const result = await f.run();
  expect(f.launch).toHaveBeenCalledOnce();
  expect(f.storage.read).toHaveBeenCalledExactlyOnceWith("asset-1", {
    maxBytes: small.byteLength,
    signal: f.input.signal,
  });
  if (!result.ok) throw new Error("Expected source PNG to be accepted");
  result.turn.receive(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } },
    }),
  );
  expect(
    result.turn.receive(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { sessionId: "new" } }))
      .send,
  ).toMatchObject({
    method: "session/prompt",
    params: {
      prompt: [
        { type: "text", text: "What is shown?" },
        { type: "image", mimeType: "image/png", data: small.toString("base64") },
      ],
    },
  });
});

it("only sends the verified image when the original contains no text", async () => {
  for (const blocks of [[image], [{ kind: "text", text: " \t" }, image]]) {
    const f = fixture(small, blocks);
    const result = await f.run();
    if (!result.ok) throw new Error("Expected the image-only source to be accepted");
    result.turn.receive(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: {
          protocolVersion: 1,
          agentCapabilities: { promptCapabilities: { image: true } },
        },
      }),
    );
    expect(
      result.turn.receive(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { sessionId: "new" } }))
        .send,
    ).toMatchObject({
      method: "session/prompt",
      params: {
        prompt: [{ type: "image", mimeType: "image/png", data: small.toString("base64") }],
      },
    });
  }
});

it("refuses oversized original source text before looking up the attachment", async () => {
  const f = fixture(small, [{ kind: "text", text: "é".repeat(MAX_ACP_TEXT_BYTES / 2 + 1) }, image]);
  await expect(f.run()).resolves.toMatchObject({ ok: false });
  expect(f.storage.findOwnedArtifact).not.toHaveBeenCalled();
  expect(f.launch).not.toHaveBeenCalled();
});

it("does not launch a text turn if the only confirmed image is unreadable", async () => {
  const f = fixture(small, [{ ...image, artifactId: "missing" }]);
  await expect(f.run()).resolves.toMatchObject({ ok: false });
  expect(f.storage.read).toHaveBeenCalledOnce();
  expect(f.launch).not.toHaveBeenCalled();
});

it("does not substitute a different original artifact's bytes", async () => {
  const f = fixture();
  const replacement = Buffer.from(small);
  replacement.writeUInt8(replacement.readUInt8(replacement.length - 1) ^ 1, replacement.length - 1);
  f.storage.read.mockResolvedValue(replacement);
  await expect(f.run()).resolves.toMatchObject({ ok: false });
  expect(f.launch).not.toHaveBeenCalled();
});

it("refuses images associated with a different source message", async () => {
  const f = fixture();
  f.input.source.id = "history-1";
  await expect(f.run()).resolves.toMatchObject({ ok: false });
  expect(f.storage.read).not.toHaveBeenCalled();
});

it("refuses steering attachments rather than sending a source-only subset", async () => {
  const f = fixture();
  f.input.hasSteeringAttachments = true;
  await expect(f.run()).resolves.toMatchObject({ ok: false });
  expect(f.storage.read).not.toHaveBeenCalled();
});

it("rejects a matching checksum when a PNG envelope contains no decodable pixels", async () => {
  const f = fixture(Buffer.concat([small.subarray(0, 33), small.subarray(-12)]));
  await expect(f.run()).resolves.toMatchObject({ ok: false });
  expect(f.storage.read).toHaveBeenCalledOnce();
  expect(f.launch).not.toHaveBeenCalled();
});

it("rejects a storage return larger than the expected original byte length", async () => {
  const f = fixture();
  f.storage.read.mockResolvedValue(oversizedPng());
  await expect(f.run()).resolves.toMatchObject({ ok: false });
  expect(f.launch).not.toHaveBeenCalled();
});

it("does not admit the original when canceled while the storage reader is pending", async () => {
  const f = fixture();
  const abort = new AbortController();
  f.input.signal = abort.signal;
  f.storage.read.mockImplementationOnce(async (_key, options) => {
    expect(options.signal).toBe(abort.signal);
    abort.abort();
    return small;
  });
  await expect(f.run()).rejects.toThrow();
  expect(f.launch).not.toHaveBeenCalled();
});

it("declines animated and compressed-metadata PNG variants rather than sending the wrong bytes", async () => {
  const animationControl = Buffer.alloc(12);
  animationControl.write("acTL");
  animationControl.writeUInt32BE(2, 4);
  for (const chunk of [animationControl, Buffer.from("zTXtDescription\0\0")]) {
    const f = fixture(pngWithAncillaryChunk(chunk));
    await expect(f.run()).resolves.toMatchObject({ ok: false });
    expect(f.launch).not.toHaveBeenCalled();
  }
});

it("does not pass a checksum-matching suffix beyond the PNG end marker", async () => {
  const f = fixture(Buffer.concat([small, Buffer.from("synthetic suffix")]));
  await expect(f.run()).resolves.toMatchObject({ ok: false });
  expect(f.launch).not.toHaveBeenCalled();
});
