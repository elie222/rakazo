export const MAX_ACP_LINE_BYTES = 128 * 1024;

const invalidFrame = () => new Error("Invalid Kimi ACP stdout frame.");

/** Read the child's NDJSON without unbounded buffering or UTF-8 replacement. */
export async function* readKimiAcpLines(
  stdout: AsyncIterable<Uint8Array>,
  signal: AbortSignal,
): AsyncGenerator<string> {
  const pending = new Uint8Array(MAX_ACP_LINE_BYTES);
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let size = 0;

  signal.throwIfAborted();
  for await (const chunk of stdout) {
    signal.throwIfAborted();
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline;
      if (size + end - start > MAX_ACP_LINE_BYTES) throw invalidFrame();
      pending.set(chunk.subarray(start, end), size);
      size += end - start;
      if (newline < 0) break;
      const length = size > 0 && pending[size - 1] === 13 ? size - 1 : size;
      if (!length) throw invalidFrame();
      let line: string;
      try {
        line = decoder.decode(pending.subarray(0, length));
      } catch {
        throw invalidFrame();
      }
      size = 0;
      yield line;
      signal.throwIfAborted();
      start = end + 1;
    }
  }
  signal.throwIfAborted();
  if (size) throw invalidFrame();
}
