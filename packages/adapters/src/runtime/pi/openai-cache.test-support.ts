import { createHash } from "node:crypto";

// https://developers.openai.com/api/docs/guides/prompt-caching
type Item = { role?: string; type?: string; content?: unknown };
export type ResponsesBody = {
  model: string;
  tools?: unknown[];
  input: Item[];
  instructions?: string;
  prompt_cache_key?: string;
  prompt_cache_options?: { mode?: "implicit" | "explicit"; ttl?: "30m" | "12h" };
  prompt_cache_retention?: "24h" | "in_memory";
};
type Prices = { input: number; read: number };

function usage(total: number, read: number, write: number, multiplier: number, prices: Prices) {
  const uncached = total - read - write;
  const cost = (read * prices.read + (uncached + write * multiplier) * prices.input) / 1e6;
  return { total, read, write, uncached, cost };
}

const minute = 60_000;

// GPT-6.2+ Responses implicit mode. Assume one worker per route, minimum guaranteed
// lifetime and synthetic visible token counts. Keys compare the unmodified wire items.
export function astraCache(count: (value: unknown) => number, prices: Prices) {
  const entries = new Map<string, { expires: number; extendedUntil: number }>();
  return (body: ResponsesBody, now: number, route = "default") => {
    const { model, tools, input, prompt_cache_key, prompt_cache_options: options } = body;
    if (body.prompt_cache_retention || JSON.stringify(input).includes('"prompt_cache_breakpoint":'))
      throw new Error("Expected implicit Responses caching without custom breakpoints");
    const long = options?.ttl === "12h";
    const tokens = input.map(count);
    const toolTokens = tools?.reduce<number>((sum, tool) => sum + count(tool), 0) ?? 0;
    const total =
      toolTokens +
      tokens.reduce((a, b) => a + b, 0) +
      (body.instructions ? count(body.instructions) : 0);
    let developerEnd = -1;
    while (input[developerEnd + 1]?.role === "developer") developerEnd++;
    const eligible = input.flatMap((item, i) =>
      item.role === "user" ||
      i === developerEnd ||
      (item.type === "function_call_output" && input[i + 1]?.type !== "function_call_output")
        ? [i]
        : [],
    );
    const last = eligible.at(-1);
    if (options?.mode === "explicit" || last === undefined) return usage(total, 0, 0, 1, prices);
    const key = (i: number) =>
      JSON.stringify([route, model, prompt_cache_key, tools, input.slice(0, i + 1)]);
    const size = (i: number) => toolTokens + tokens.slice(0, i + 1).reduce((a, b) => a + b, 0);
    const writeThrough = size(last);
    if (writeThrough < 1024) return usage(total, 0, 0, 1, prices);
    let read = 0;
    const lookups = eligible.slice(-21).reverse();
    if (developerEnd >= 0 && !lookups.includes(developerEnd)) lookups.push(developerEnd);
    for (const i of lookups) {
      const entry = entries.get(key(i));
      if (!entry || (long ? entry.extendedUntil : entry.expires) <= now) continue;
      read = size(i);
      if (!long) entry.expires = Math.max(entry.expires, now + 30 * minute);
      break;
    }
    if (read < writeThrough) {
      const expires = now + (long ? 720 : 30) * minute;
      entries.set(key(last), { expires, extendedUntil: long ? expires : 0 });
    }
    return usage(total, read, writeThrough - read, long ? 2.5 : 1.25, prices);
  };
}

// Pre-5.6 models use model-specific intervals and hidden offsets. Supply those
// assumptions explicitly. Reported reads always round down to 128 visible tokens.
export function legacyCache(
  tokenize: (body: ResponsesBody) => readonly number[],
  prices: Prices,
  profile: { interval: number; hidden: number; minimum: number; idleMs: number },
) {
  if (profile.interval <= 0) throw new Error("Cache interval must be positive");
  const entries = new Map<string, number>();
  return (body: ResponsesBody, now: number, route = "default") => {
    const tokens = tokenize(body);
    const { interval, hidden, minimum, idleMs } = profile;
    const ttl = body.prompt_cache_retention === "24h" ? 1440 * minute : idleMs;
    // Incrementally extend the token prefix rather than serializing the entire
    // history at every 128-token interval.
    const prefix = createHash("sha256").update(
      JSON.stringify([route, body.model, body.prompt_cache_key]),
    );
    let start = 0;
    let read = 0;
    for (
      let end = Math.ceil((minimum + hidden) / interval) * interval - hidden;
      end <= tokens.length;
      end += interval
    ) {
      prefix.update(JSON.stringify(tokens.slice(start, end)));
      start = end;
      const key = prefix.copy().digest("hex");
      if ((entries.get(key) ?? 0) > now) read = Math.floor(end / 128) * 128;
      entries.set(key, Math.max(entries.get(key) ?? 0, now + ttl));
    }
    return usage(tokens.length, read, 0, 1, prices);
  };
}
