import { createHash } from "node:crypto";

type Block = { [key: string]: unknown; type?: string; cache_control?: unknown };
type Request = {
  model?: string;
  tools?: Block[];
  system?: string | Block[];
  messages: { role: string; content: string | Block[] }[];
  tool_choice?: unknown;
  cache_control?: unknown;
};
type Options = {
  minimum: number;
  tokens: (blocks: unknown[]) => number;
  rates: { input: number; read: number; write: number; longWrite: number };
};
const short = 300_000;
const long = 3_600_000;

/**
 * Offline Messages API input accounting for sequential requests. Explicit markers only.
 * https://platform.claude.com/docs/en/build-with-claude/prompt-caching
 * The caller supplies token counts, pricing per million and the cache isolation boundary.
 * No speculative eviction, concurrent writes, output billing or server-injected tokens.
 */
export class AnthropicCache {
  private entries = new Map<string, { expires: number; ttl: number }>();
  constructor(private options: Options) {}
  request(body: Request, nowMs: number, route: string) {
    if (body.cache_control) throw new Error("Automatic breakpoints are not simulated");
    const blocks: unknown[] = [];
    const keys: string[] = [];
    const marks: { end: number; ttl: number }[] = [];
    const hash = createHash("sha256").update(JSON.stringify([route, body.model]));
    function append(role: string, items: string | Block[]) {
      for (const { cache_control, ...part } of typeof items === "string"
        ? [{ type: "text", text: items }]
        : items) {
        const block = [role, part];
        blocks.push(block);
        hash.update(JSON.stringify(block));
        keys.push(hash.copy().digest("hex"));
        if (!cache_control) continue;
        const marker = cache_control as { type: string; ttl?: string };
        if (marker.type !== "ephemeral" || (marker.ttl && !["5m", "1h"].includes(marker.ttl)))
          throw new Error("Unsupported cache marker");
        const ttl = marker.ttl === "1h" ? long : short;
        if (marks.length >= 4 || ttl > (marks.at(-1)?.ttl ?? long))
          throw new Error("Invalid cache breakpoint count or TTL order");
        marks.push({ end: blocks.length, ttl });
      }
    }
    append("tools", body.tools ?? []);
    append("system", body.system ?? []);
    hash.update(JSON.stringify(body.tool_choice ?? null));
    for (const message of body.messages) append(message.role, message.content);
    const { tokens, minimum, rates } = this.options;
    const total = tokens(blocks);
    const size = (end: number) => (end === blocks.length ? total : tokens(blocks.slice(0, end)));
    let hit = 0;
    for (const { end } of marks) {
      for (let i = end; i > Math.max(hit, end - 20); i--) {
        const entry = this.entries.get(keys[i - 1]!);
        if (entry && entry.expires > nowMs) {
          hit = i;
          break;
        }
      }
    }
    const read = hit ? size(hit) : 0;
    if (hit) {
      const entry = this.entries.get(keys[hit - 1]!)!;
      entry.expires = nowMs + entry.ttl;
    }
    let write = 0,
      longWrite = 0;
    for (const { end, ttl } of marks) {
      if (end <= hit) continue;
      const count = size(end);
      if (count < minimum) continue;
      const delta = count - read - write - longWrite;
      if (ttl === long) longWrite += delta;
      else write += delta;
      this.entries.set(keys[end - 1]!, { expires: nowMs + ttl, ttl });
    }
    const uncached = total - read - write - longWrite;
    const cost =
      (uncached * rates.input +
        read * rates.read +
        write * rates.write +
        longWrite * rates.longWrite) /
      1e6;
    return { total, read, write, longWrite, uncached, cost };
  }
}
