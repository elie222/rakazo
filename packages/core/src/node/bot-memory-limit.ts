import { byteLength } from "../primitives/utf8.js";

/** Honor existing deployments' explicit byte limits. Otherwise count Unicode
 * code points so an entry's allowance doesn't depend on its UTF-8 encoding. */
export function botMemoryBudget(maxBytes?: number) {
  const kb = Number(process.env.RAKAZO_BOT_MEMORY_MAX_KB);
  const bytes = maxBytes ?? (Number.isSafeInteger(kb) && kb >= 1 ? kb * 1024 : undefined);
  if (bytes !== undefined) {
    return { limit: bytes, inline: bytes, unit: "byte", measure: byteLength } as const;
  }
  return {
    limit: 16_000,
    inline: 4_000,
    unit: "character",
    measure: (text: string) => Array.from(text).length,
  } as const;
}
