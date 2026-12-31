import { createHash } from "node:crypto";
import type { AdapterContext } from "@rakazo/adapter-kit";
import { cancelResponseBody, mapConcurrent, withAbort } from "@rakazo/core";
import type { prepareOpenAiCompatibleConnect } from "../../../runtime/pi/models/pi-openai-compatible-provider.js";
import { createOpenAiCompatibleFetch } from "../../../runtime/pi/models/pi-openai-compatible-provider.js";
import { readBodyCapped } from "../../../web/web-ssrf.js";

// Only vectors are cached. Every lookup rebuilds candidates from currently readable notes.
const vectors = new Map<string, Float32Array>();
const maxEntries = 4096;
const indexing = new Map<
  string,
  { promise: Promise<void>; controller: AbortController; waiters: number }
>();

function normalize(vector: unknown) {
  if (!Array.isArray(vector) || vector.length > 4096 || !vector.every(Number.isFinite))
    throw Error("Invalid vector");
  const length = Math.hypot(...vector);
  if (!length || !Number.isFinite(length)) throw Error("Invalid vector norm");
  return Float32Array.from(vector, (v) => v / length);
}

export async function memorySimilarities(
  connection: ReturnType<typeof prepareOpenAiCompatibleConnect>,
  notes: string[],
  query: string,
  context: Pick<AdapterContext, "spaceId" | "botId" | "userId" | "signal">,
  transport?: typeof globalThis.fetch,
) {
  if (notes.length > 2048) throw Error("Too many memory entries");
  const { modelId: model, baseUrl: base, apiKey } = connection;
  const send = createOpenAiCompatibleFetch(transport, undefined, { allowPrivate: true });
  const { signal } = context;
  signal?.throwIfAborted();
  const prefix = JSON.stringify([base, model, context.spaceId, context.botId, context.userId]);
  const keys = notes.map((note) => createHash("sha256").update(prefix).update(note).digest("hex"));
  async function embed(input: string[], signal?: AbortSignal) {
    const response = await send(`${base}/embeddings`, {
      method: "POST",
      signal,
      headers: {
        "Content-Type": "application/json",
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify({ model, input, encoding_format: "float" }),
    });
    if (!response.ok) {
      cancelResponseBody(response);
      throw Error("Embedding request failed");
    }
    const { data } = JSON.parse(
      new TextDecoder().decode(await readBodyCapped(response, 4 * 1024 * 1024, signal)),
    );
    if (!Array.isArray(data) || data.length !== input.length)
      throw Error("Incomplete embedding batch");
    return data
      .sort((a, b) => a.index - b.index)
      .map((item, i) => {
        if (item.index !== i) throw Error("Invalid embedding index");
        return normalize(item.embedding);
      });
  }
  // A model can issue several searches in one turn. Share the cold index build,
  // but never the query vector, across concurrent lookups of the same notes.
  async function indexNotes(signal: AbortSignal) {
    const missing = notes.map((text, i) => ({ text, i })).filter(({ i }) => !vectors.has(keys[i]!));
    // Limit in-flight vector responses per lookup, not the time available for a cold index.
    const batches = Array.from({ length: Math.ceil(missing.length / 32) }, (_, i) =>
      missing.slice(i * 32, (i + 1) * 32),
    );
    await mapConcurrent(batches, 4, async (batch) => {
      signal.throwIfAborted();
      const result = await embed(
        batch.map(({ text }) => Array.from(text).slice(0, 500).join("")),
        signal,
      );
      for (const [offset, { i }] of batch.entries()) {
        if (vectors.size >= maxEntries) vectors.delete(vectors.keys().next().value!);
        vectors.set(keys[i]!, result[offset]!);
      }
    });
  }
  const indexKey = createHash("sha256").update(keys.join("")).digest("hex");
  let pending = indexing.get(indexKey);
  if (!pending) {
    const controller = new AbortController();
    pending = { promise: indexNotes(controller.signal), controller, waiters: 0 };
    indexing.set(indexKey, pending);
  }
  // Cancelling one query must not cancel another caller's index build.
  pending.waiters++;
  let q: Float32Array | undefined;
  try {
    [[q]] = await Promise.all([embed([query], signal), withAbort(pending.promise, signal)]);
  } finally {
    if (--pending.waiters === 0) {
      indexing.delete(indexKey);
      pending.controller.abort();
    }
  }
  if (!q) throw Error("Missing query embedding");
  const found = keys.map((key) => vectors.get(key));
  return found.map((vector, i) => {
    if (!vector || vector.length !== q.length) {
      vectors.delete(keys[i]!);
      throw Error("Embedding dimension changed");
    }
    return vector.reduce((sum, v, j) => sum + v * q[j]!, 0);
  });
}
