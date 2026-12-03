/**
 * What a bot may write to its memory: `RAKAZO_BOT_MEMORY_MAX_KB` kilobytes when it is a positive
 * integer, else 4 KB. People can still write more by hand.
 */
export function botMemoryMaxBytes(): number {
  const kilobytes = Number(process.env.RAKAZO_BOT_MEMORY_MAX_KB?.trim() || 4);
  return (Number.isSafeInteger(kilobytes) && kilobytes >= 1 ? kilobytes : 4) * 1024;
}
