import { createHash } from "node:crypto";
import type { AdapterContext } from "@rakazo/adapter-kit";
import { deadlineSignal, withAbort } from "@rakazo/core";
import type { prepareOpenAiCompatibleConnect } from "../../../runtime/pi/models/pi-openai-compatible-provider.js";
import { createOpenAiCompatibleFetch } from "../../../runtime/pi/models/pi-openai-compatible-provider.js";
import { readBodyCapped } from "../../../web/web-ssrf.js";

// Only vectors are cached. Every lookup rebuilds candidates from currently readable notes.
const vectors = new Map<string, Float32Array>();
const maxEntries = 4096;
const indexing = new Map<string, Promise<void>>();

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
  const signal = deadlineSignal(3000, context.signal);
  const prefix = JSON.stringify([base, model, context.spaceId, context.botId, context.userId]);
  const keys = notes.map((note) => createHash("sha256").update(prefix).update(note).digest("hex"));
  async function embed(input: string[]) {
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
      await response.body?.cancel();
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
  async function indexNotes() {
    const missing = notes.map((text, i) => ({ text, i })).filter(({ i }) => !vectors.has(keys[i]!));
    for (let start = 0; start < missing.length; start += 32) {
      const batch = missing.slice(start, start + 32);
      const result = await embed(batch.map(({ text }) => Array.from(text).slice(0, 500).join("")));
      for (const [offset, { i }] of batch.entries()) {
        if (vectors.size >= maxEntries) vectors.delete(vectors.keys().next().value!);
        vectors.set(keys[i]!, result[offset]!);
      }
    }
  }
  const indexKey = createHash("sha256").update(keys.join("")).digest("hex");
  let pending = indexing.get(indexKey);
  if (!pending) {
    pending = indexNotes().finally(() => indexing.delete(indexKey));
    indexing.set(indexKey, pending);
  }
  const [[q]] = await Promise.all([embed([query]), withAbort(pending, signal)]);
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
