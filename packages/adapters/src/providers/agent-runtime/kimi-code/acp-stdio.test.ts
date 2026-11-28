import { describe, expect, it } from "vitest";
import { MAX_ACP_LINE_BYTES, readKimiAcpLines } from "./acp-stdio.js";

async function* chunks(...parts: Uint8Array[]) {
  yield* parts;
}

async function collect(input: AsyncIterable<Uint8Array>, signal = new AbortController().signal) {
  const lines: string[] = [];
  for await (const line of readKimiAcpLines(input, signal)) lines.push(line);
  return lines;
}

describe("Kimi ACP stdout framing", () => {
  it("preserves multibyte characters split one byte at a time, and accepts LF and CRLF", async () => {
    const frame = JSON.stringify({ text: "收到，继续。🌱" });
    const input = Buffer.from(`${frame}\r\n{}\n`);
    await expect(
      collect(chunks(...Array.from(input, (byte) => Uint8Array.of(byte)))),
    ).resolves.toEqual([frame, "{}"]);
  });

  it("accepts the byte limit even when the LF arrives separately", async () => {
    const frame = "a".repeat(MAX_ACP_LINE_BYTES);
    await expect(collect(chunks(Buffer.from(frame), Buffer.from("\n")))).resolves.toEqual([frame]);
  });

  it("rejects oversized raw bytes before a newline even if the decoded string fits", async () => {
    const unicode = Buffer.from("甲".repeat(Math.floor(MAX_ACP_LINE_BYTES / 3)));
    const reader = readKimiAcpLines(
      chunks(unicode, Buffer.from("乙")),
      new AbortController().signal,
    );
    await expect(reader.next()).rejects.toThrow("Invalid Kimi ACP stdout frame.");
  });

  it("rejects incomplete EOF rather than yielding an unterminated frame", async () => {
    const reader = readKimiAcpLines(chunks(Buffer.from("{}\n{")), new AbortController().signal);
    await expect(reader.next()).resolves.toMatchObject({ value: "{}", done: false });
    await expect(reader.next()).rejects.toThrow("Invalid Kimi ACP stdout frame.");
  });

  it("rejects an incomplete UTF-8 code point at a frame boundary", async () => {
    await expect(collect(chunks(Uint8Array.of(0xf0, 0x9f, 10)))).rejects.toThrow(
      "Invalid Kimi ACP stdout frame.",
    );
  });

  it("rejects a blank line", async () => {
    await expect(collect(chunks(Buffer.from("\r\n")))).rejects.toThrow(
      "Invalid Kimi ACP stdout frame.",
    );
  });

  it("does not emit a second already-buffered line after cancellation", async () => {
    const controller = new AbortController();
    const reader = readKimiAcpLines(chunks(Buffer.from("{}\n{}\n")), controller.signal);
    await expect(reader.next()).resolves.toMatchObject({ value: "{}", done: false });
    controller.abort();
    await expect(reader.next()).rejects.toMatchObject({ name: "AbortError" });
  });
});
